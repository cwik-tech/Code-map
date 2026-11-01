// A bounded, read-only parser for POSIX sh, bash and zsh scripts. It builds a syntax tree from the text and runs no shell.
// It covers the grammar that the facts need: commands, words with quotes and expansions, functions, compound commands,
// here-documents and test commands. A construct that it cannot close becomes a syntax error, and the parse continues.

export const shellLimits = { bytes: 1024 * 1024, depth: 64, nodes: 200000 };

const reservedEnds = new Set(['then', 'elif', 'else', 'fi', 'do', 'done', 'esac', '}', 'in']);
const nameRe = /^[A-Za-z_][A-Za-z0-9_]*$/;
const assignmentRe = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?(\+?)=/;
const functionNameRe = /^[^\s'"`$|&;()<>\\]+$/;
const metaChars = new Set([' ', '\t', '\n', ';', '&', '|', '(', ')', '<', '>']);

class LimitError extends Error {}

/**
 * The syntax tree of one script. `dialect` is 'sh', 'bash', 'zsh' or 'bats'. The result is { body, errors, heredocs }. Each
 * error is { line, column, message }. A limit (size, nesting or node count) gives one error and an empty body.
 */
export function parseShell(text, { dialect = 'sh' } = {}) {
  if (Buffer.byteLength(text) > shellLimits.bytes) return { body: list([]), errors: [{ line: 1, column: 1, message: `The file exceeds the ${shellLimits.bytes} byte parser limit.` }], heredocs: 0, limited: true };
  const parser = new Parser(text, dialect);
  try {
    const body = parser.parseList(null);
    parser.skipSeparators();
    while (parser.pos < text.length) {
      const before = parser.pos;
      parser.error(`Unexpected "${parser.peekWordText() || text[parser.pos]}".`);
      parser.skipUnexpected();
      body.items.push(...parser.parseList(null).items);
      parser.skipSeparators();
      if (parser.pos === before) parser.pos++;
    }
    return { body, errors: parser.errors, heredocs: parser.heredocCount, limited: false };
  } catch (error) {
    if (!(error instanceof LimitError)) throw error;
    return { body: list([]), errors: [...parser.errors, { ...parser.place(parser.pos), message: error.message }], heredocs: parser.heredocCount, limited: true };
  }
}

const list = (items) => ({ type: 'list', items });

class Parser {
  constructor(text, dialect) {
    this.text = text; this.pos = 0; this.dialect = dialect; this.errors = []; this.pending = []; this.heredocCount = 0;
    this.depth = 0; this.nodes = 0; this.braces = 0;
    this.lineStarts = [0];
    for (let i = 0; i < text.length; i++) if (text[i] === '\n') this.lineStarts.push(i + 1);
  }

  place(pos) {
    let low = 0, high = this.lineStarts.length - 1;
    while (low < high) { const mid = (low + high + 1) >> 1; if (this.lineStarts[mid] <= pos) low = mid; else high = mid - 1; }
    return { line: low + 1, column: pos - this.lineStarts[low] + 1 };
  }
  line(pos = this.pos) { return this.place(pos).line; }
  error(message, pos = this.pos) { if (this.errors.length < 50) this.errors.push({ ...this.place(Math.min(pos, this.text.length)), message }); }
  node(value) { if (++this.nodes > shellLimits.nodes) throw new LimitError(`The script exceeds the ${shellLimits.nodes} node parser limit.`); return value; }
  enter() { if (++this.depth > shellLimits.depth) throw new LimitError(`The script exceeds the nesting limit of ${shellLimits.depth}.`); }
  leave() { this.depth--; }

  at(offset = 0) { return this.text[this.pos + offset]; }
  startsWith(value) { return this.text.startsWith(value, this.pos); }

  /** Blanks, line continuations and comments, but not newlines. */
  skipBlanks() {
    for (;;) {
      const c = this.at();
      if (c === ' ' || c === '\t' || c === '\r') this.pos++;
      else if (c === '\\' && this.at(1) === '\n') this.pos += 2;
      else if (c === '#') { while (this.pos < this.text.length && this.at() !== '\n') this.pos++; }
      else return;
    }
  }

  /** A newline also ends the bodies of the pending here-documents, which start on the next line. */
  newline() { this.pos++; if (this.pending.length) this.readHeredocs(); }

  skipNewlines() { for (;;) { this.skipBlanks(); if (this.at() === '\n') this.newline(); else return; } }

  skipSeparators() { for (;;) { this.skipBlanks(); const c = this.at(); if (c === '\n') this.newline(); else if (c === ';' && this.at(1) !== ';' && this.at(1) !== '&' && this.at(1) !== '|') this.pos++; else return; } }

  readHeredocs() {
    const pending = this.pending; this.pending = [];
    for (const doc of pending) {
      let found = false;
      while (this.pos < this.text.length) {
        const end = this.text.indexOf('\n', this.pos), stop = end < 0 ? this.text.length : end;
        let line = this.text.slice(this.pos, stop).replace(/\r$/, '');
        if (doc.strip) line = line.replace(/^\t+/, '');
        this.pos = end < 0 ? this.text.length : end + 1;
        if (line === doc.delimiter) { found = true; break; }
      }
      if (!found) this.error(`The here-document "${doc.delimiter}" has no end line.`, doc.pos);
    }
  }

  skipUnexpected() {
    for (const op of [';;&', ';;', ';&', ';|']) if (this.startsWith(op)) { this.pos += op.length; return; }
    this.pos++;
  }

  /** The text of the next bare word at this point (for reserved-word checks), without moving. */
  peekWordText() {
    const start = this.pos;
    let end = start;
    while (end < this.text.length && !metaChars.has(this.text[end]) && !'\'"`$\\\r'.includes(this.text[end])) end++;
    return this.text.slice(start, end);
  }

  /** True when the next word is the reserved word `word`, followed by a delimiter. */
  peekReserved(word) {
    if (!this.startsWith(word)) return false;
    const next = this.text[this.pos + word.length];
    return next === undefined || metaChars.has(next) || next === '\r';
  }

  atListEnd(ends) {
    this.skipBlanks();
    const c = this.at();
    if (c === undefined) return true;
    if (c === ')') return true;
    if (c === ';' && (this.at(1) === ';' || this.at(1) === '&' || this.at(1) === '|')) return true;
    if (ends) for (const word of ends) if (this.peekReserved(word)) return true;
    return false;
  }

  /** And-or lists separated by ";", "&" or newlines, up to one of the reserved words in `ends`, a ")" or the end of the text. */
  parseList(ends) {
    this.enter();
    const items = [];
    for (;;) {
      this.skipSeparators();
      if (this.atListEnd(ends)) break;
      const before = this.pos;
      const item = this.parseAndOr(ends);
      if (item) items.push(item);
      this.skipBlanks();
      const c = this.at();
      if (c === '&' && this.at(1) !== '&' && this.at(1) !== '>') { this.pos++; if (item) item.background = true; }
      else if (c === ';' && this.at(1) !== ';' && this.at(1) !== '&' && this.at(1) !== '|') this.pos++;
      else if (c === '\n') this.newline();
      else if (this.atListEnd(ends)) continue;
      else if (this.pos === before) { this.error(`Unexpected "${c}".`); this.pos++; }
      // Otherwise the command ended without a separator, for example before a zsh "}". The next turn reads on.
    }
    this.leave();
    return list(items);
  }

  parseAndOr(ends) {
    const line = this.line();
    const first = this.parsePipeline(ends);
    if (!first) return null;
    const rest = [];
    for (;;) {
      this.skipBlanks();
      const op = this.startsWith('&&') ? '&&' : this.startsWith('||') ? '||' : null;
      if (!op) break;
      this.pos += 2;
      this.skipNewlines();
      const pipeline = this.parsePipeline(ends);
      if (!pipeline) { this.error(`A command must follow "${op}".`); break; }
      rest.push({ op, pipeline });
    }
    return this.node({ type: 'andor', first, rest, background: false, line });
  }

  parsePipeline(ends) {
    this.skipBlanks();
    let negated = false;
    for (;;) {
      if (this.peekReserved('!')) { negated = !negated; this.pos++; this.skipBlanks(); continue; }
      if (this.peekReserved('time') || this.peekReserved('coproc') || this.peekReserved('nocorrect')) { this.pos += this.peekWordText().length; this.skipBlanks(); continue; }
      break;
    }
    const commands = [];
    for (;;) {
      const command = this.parseCommand(ends);
      if (!command) break;
      commands.push(command);
      this.skipBlanks();
      if (this.at() === '|' && this.at(1) !== '|') { this.pos += this.at(1) === '&' ? 2 : 1; this.skipNewlines(); continue; }
      break;
    }
    return commands.length ? this.node({ type: 'pipeline', negated, commands }) : null;
  }

  parseCommand(ends) {
    this.skipBlanks();
    const start = this.pos, line = this.line();
    if (this.atListEnd(ends)) return null;
    for (const word of ['then', 'elif', 'else', 'fi', 'do', 'done', 'esac', '}']) if (this.peekReserved(word)) {
      this.error(`Unexpected "${word}".`);
      this.pos += word.length;
      return null;
    }
    const c = this.at();
    let command;
    if (c === '(' && this.at(1) === '(') command = this.parseArithmeticCommand();
    else if (c === '(' && this.at(1) === ')' && this.dialect === 'zsh') command = this.parseFunctionBody([], start, line, true);
    else if (c === '(') {
      this.pos++;
      const body = this.parseList(null);
      this.skipNewlines();
      if (this.at() === ')') this.pos++; else this.error('The subshell has no ")".', start);
      command = { type: 'subshell', body };
    } else if (this.peekReserved('{')) command = this.parseGroup();
    else if (this.peekReserved('if')) command = this.parseIf();
    else if (this.peekReserved('while') || this.peekReserved('until')) command = this.parseLoop();
    else if (this.peekReserved('for') || this.peekReserved('select') || this.peekReserved('foreach')) command = this.parseFor();
    else if (this.peekReserved('repeat')) command = this.parseRepeat();
    else if (this.peekReserved('case')) command = this.parseCase();
    else if (this.peekReserved('function')) command = this.parseFunctionKeyword();
    else if (this.peekReserved('[[')) command = this.parseTest();
    else command = this.parseSimple();
    if (!command) return null;
    if (command.type !== 'simple' && command.type !== 'function') command.redirects = this.parseTrailingRedirects();
    if (command.type === 'group' && this.dialect === 'zsh' && (this.skipBlanks(), this.peekReserved('always'))) {
      this.pos += 'always'.length; this.skipBlanks();
      if (this.peekReserved('{')) command.always = this.parseGroup(); else this.error('"always" needs a "{ ... }" block.');
    }
    return this.node({ line, end: this.line(Math.max(start, this.pos - 1)), ...command });
  }

  parseTrailingRedirects() {
    const redirects = [];
    for (;;) {
      this.skipBlanks();
      const redirect = this.tryRedirect();
      if (!redirect) return redirects;
      redirects.push(redirect);
    }
  }

  expectWord(word, construct, start) {
    this.skipSeparators();
    if (this.peekReserved(word)) { this.pos += word.length; return true; }
    this.error(`The ${construct} has no "${word}".`, start);
    return false;
  }

  parseGroup() {
    const start = this.pos;
    this.pos++;
    this.braces++;
    const body = this.parseList(['}']);
    this.braces--;
    this.expectWord('}', '"{" group', start);
    return { type: 'group', body };
  }

  parseIf() {
    const start = this.pos;
    this.pos += 2;
    const clauses = [];
    let elseBody = null;
    const condition = this.parseList(['then']);
    if (!this.expectWord('then', '"if" command', start)) return { type: 'if', clauses: [{ condition, body: list([]) }], elseBody };
    clauses.push({ condition, body: this.parseList(['elif', 'else', 'fi']), line: this.line(start) });
    for (;;) {
      this.skipSeparators();
      if (this.peekReserved('elif')) {
        const at = this.pos;
        this.pos += 4;
        const next = this.parseList(['then']);
        if (!this.expectWord('then', '"elif" clause', at)) break;
        clauses.push({ condition: next, body: this.parseList(['elif', 'else', 'fi']), line: this.line(at) });
        continue;
      }
      if (this.peekReserved('else')) { this.pos += 4; elseBody = this.parseList(['fi']); }
      break;
    }
    this.expectWord('fi', '"if" command', start);
    return { type: 'if', clauses, elseBody };
  }

  parseLoop() {
    const start = this.pos, kind = this.peekReserved('while') ? 'while' : 'until';
    this.pos += kind.length;
    const condition = this.parseList(['do']);
    const body = this.parseDoBody(start, `"${kind}" loop`);
    return { type: 'loop', kind, condition, body };
  }

  /** `do ... done`, or a zsh `{ ... }` body. */
  parseDoBody(start, construct) {
    this.skipSeparators();
    if (this.dialect === 'zsh' && this.peekReserved('{')) return this.parseGroup().body;
    if (!this.expectWord('do', construct, start)) return list([]);
    const body = this.parseList(['done']);
    this.expectWord('done', construct, start);
    return body;
  }

  parseFor() {
    const start = this.pos, keyword = this.peekWordText();
    this.pos += keyword.length;
    this.skipBlanks();
    if (this.startsWith('((')) {
      const arithmetic = this.parseArithmeticCommand();
      return { type: 'for', kind: keyword, variables: [], words: null, arithmetic: arithmetic.text, body: this.parseDoBody(start, `"${keyword}" loop`) };
    }
    const variables = [];
    while (true) {
      this.skipBlanks();
      const name = this.peekWordText();
      if (!nameRe.test(name) || name === 'in' || name === 'do') break;
      variables.push(name); this.pos += name.length;
      if (this.dialect !== 'zsh') break;
    }
    if (!variables.length) this.error(`The "${keyword}" loop has no variable name.`, start);
    let words = null;
    this.skipBlanks();
    if (this.at() === '(' && this.dialect === 'zsh') {
      this.pos++;
      words = this.readWordsUntil(')');
      this.skipBlanks();
      if (!this.peekReserved('do') && !this.peekReserved('{')) {
        const body = this.parseCommand(null);
        return { type: 'for', kind: keyword, variables, words, body: list(body ? [{ type: 'andor', first: { type: 'pipeline', negated: false, commands: [body] }, rest: [], background: false, line: body.line }] : []) };
      }
    } else {
      this.skipNewlines();
      if (this.peekReserved('in')) {
        this.pos += 2;
        words = [];
        for (;;) {
          this.skipBlanks();
          const c = this.at();
          if (c === undefined || c === '\n' || c === ';') break;
          const word = this.readWord();
          if (!word) break;
          words.push(word);
        }
      }
    }
    return { type: 'for', kind: keyword, variables, words, body: this.parseDoBody(start, `"${keyword}" loop`) };
  }

  parseRepeat() {
    const start = this.pos;
    this.pos += 'repeat'.length;
    this.skipBlanks();
    const count = this.readWord();
    this.skipBlanks();
    if (this.peekReserved('do') || this.peekReserved('{') || this.at() === '\n' || this.at() === ';') return { type: 'for', kind: 'repeat', variables: [], words: count ? [count] : [], body: this.parseDoBody(start, '"repeat" loop') };
    const body = this.parseCommand(null);
    return { type: 'for', kind: 'repeat', variables: [], words: count ? [count] : [], body: list(body ? [{ type: 'andor', first: { type: 'pipeline', negated: false, commands: [body] }, rest: [], background: false, line: body.line }] : []) };
  }

  /** Words up to a closing character (zsh `for x (a b c)`), across newlines. */
  readWordsUntil(close) {
    const words = [];
    for (;;) {
      this.skipNewlines();
      if (this.at() === undefined) { this.error(`A "${close}" is missing.`); return words; }
      if (this.at() === close) { this.pos++; return words; }
      const word = this.readWord();
      if (!word) { this.pos++; continue; }
      words.push(word);
    }
  }

  parseCase() {
    const start = this.pos;
    this.pos += 4;
    this.skipBlanks();
    const subject = this.readWord();
    if (!subject) this.error('The "case" command has no word.', start);
    this.skipNewlines();
    if (!this.peekReserved('in') && !(this.dialect === 'zsh' && this.peekReserved('{'))) { this.error('The "case" command has no "in".', start); return { type: 'case', subject, arms: [] }; }
    const braced = !this.peekReserved('in');
    this.pos += braced ? 1 : 2;
    const close = braced ? '}' : 'esac';
    const arms = [];
    for (;;) {
      this.skipSeparators();
      if (this.at() === undefined) { this.error('The "case" command has no "esac".', start); break; }
      if (this.peekReserved(close)) { this.pos += close.length; break; }
      const armLine = this.line();
      if (this.at() === '(') this.pos++;
      const patterns = [];
      for (;;) {
        this.skipBlanks();
        const word = this.readWord({ casePattern: true });
        if (word) patterns.push(word);
        this.skipBlanks();
        if (this.at() === '|') { this.pos++; continue; }
        break;
      }
      this.skipBlanks();
      if (this.at() !== ')') {
        this.error('A "case" pattern has no ")".');
        while (this.pos < this.text.length && this.at() !== '\n') this.pos++;
        continue;
      }
      this.pos++;
      const body = this.parseList([close]);
      let terminator = null;
      this.skipBlanks();
      for (const op of [';;&', ';;', ';&', ';|']) if (this.startsWith(op)) { terminator = op; this.pos += op.length; break; }
      arms.push({ patterns, body, line: armLine, terminator });
      if (!terminator) {
        this.skipSeparators();
        if (this.peekReserved(close)) { this.pos += close.length; break; }
        if (this.at() === undefined) { this.error('The "case" command has no "esac".', start); break; }
      }
    }
    return { type: 'case', subject, arms };
  }

  parseFunctionKeyword() {
    const start = this.pos, line = this.line();
    this.pos += 'function'.length;
    const names = [];
    for (;;) {
      this.skipBlanks();
      if (this.at() === '{' || this.at() === '(' || this.at() === '\n' || this.at() === undefined) break;
      const name = this.readWord();
      if (!name) break;
      names.push(staticText(name) ?? name.text);
      if (this.dialect !== 'zsh') break;
    }
    this.skipBlanks();
    if (this.at() === '(' && this.at(1) === ')') this.pos += 2;
    else if (this.at() === '(') { this.skipSpacedParens(); }
    if (!names.length) this.error('The "function" keyword has no name.', start);
    return this.parseFunctionBody(names, start, line);
  }

  /** `()` with blanks between the parentheses: `name ( ) { ... }`. */
  skipSpacedParens() {
    const save = this.pos;
    this.pos++;
    this.skipBlanks();
    if (this.at() === ')') { this.pos++; return true; }
    this.pos = save;
    return false;
  }

  /** The body of a function: a compound command, or one simple command in zsh. An empty name list is a zsh anonymous function. */
  parseFunctionBody(names, start, line, anonymous = false) {
    if (anonymous) this.pos += 2;
    this.skipNewlines();
    const bodyStart = this.pos;
    const body = this.parseCommand(null);
    if (!body) this.error('The function has no body.', start);
    const args = [];
    if (anonymous) for (;;) { this.skipBlanks(); const c = this.at(); if (c === undefined || metaChars.has(c)) break; const word = this.readWord(); if (!word) break; args.push(word); }
    return { type: 'function', names, body: body ?? { type: 'group', body: list([]), line: this.line(bodyStart), end: this.line(bodyStart) }, anonymous, args, line, end: this.line(Math.max(start, this.pos - 1)) };
  }

  parseArithmeticCommand() {
    const start = this.pos;
    this.pos += 2;
    const textStart = this.pos;
    let depth = 0;
    while (this.pos < this.text.length) {
      const c = this.at();
      if (c === '(') depth++;
      else if (c === ')') {
        if (depth === 0 && this.at(1) === ')') { const text = this.text.slice(textStart, this.pos); this.pos += 2; return { type: 'arith', text, words: this.expansionsIn(text, textStart) }; }
        depth--;
      } else if (c === '\'' || c === '"') { this.readWord(); continue; }
      else if (c === '$' && this.at(1) === '(') { this.readWord(); continue; }
      else if (c === '\n') { this.pos++; continue; }
      this.pos++;
    }
    this.error('The arithmetic command has no "))".', start);
    return { type: 'arith', text: this.text.slice(textStart), words: [] };
  }

  /** The command substitutions inside an arithmetic text, so that their commands count. */
  expansionsIn(text, offset) {
    if (!text.includes('$(') && !text.includes('`')) return [];
    const save = this.pos, words = [];
    for (let i = 0; i < text.length; i++) if (text[i] === '$' && text[i + 1] === '(' && text[i + 2] !== '(' || text[i] === '`') {
      this.pos = offset + i;
      const word = this.readWord();
      if (word) words.push(word);
      i = this.pos - offset - 1;
    }
    this.pos = save;
    return words;
  }

  /** `[[ ... ]]`: words and the && and || operators that join its tests. */
  parseTest() {
    const start = this.pos;
    this.pos += 2;
    const words = [];
    let operators = 0, regex = false;
    for (;;) {
      this.skipBlanks();
      if (this.at() === '\n') { this.pos++; continue; }
      if (this.at() === undefined) { this.error('The "[[" test has no "]]".', start); break; }
      if (this.startsWith(']]') && (this.text[this.pos + 2] === undefined || metaChars.has(this.text[this.pos + 2]) || this.text[this.pos + 2] === '\r')) { this.pos += 2; break; }
      if (this.startsWith('&&') || this.startsWith('||')) { operators++; this.pos += 2; continue; }
      if ((this.at() === '(' || this.at() === ')' || this.at() === '!') && !regex) { this.pos++; continue; }
      const word = this.readWord({ test: true, regex });
      if (!word) { this.pos++; continue; }
      regex = word.text === '=~';
      words.push(word);
    }
    return { type: 'test', words, operators };
  }

  /** A redirection at this point, or null. The target of a here-document is its delimiter. */
  tryRedirect() {
    if (this.dialect === 'zsh' && this.at() === '<' && this.numericGlob()) return null;
    const save = this.pos;
    let fd = '';
    if (this.at() === '{') {
      const match = /^\{[A-Za-z_][A-Za-z0-9_]*\}(?=[<>])/.exec(this.text.slice(this.pos, this.pos + 70));
      if (match) { fd = match[0]; this.pos += fd.length; }
    }
    while (/[0-9]/.test(this.at() ?? '') && !fd) { fd += this.at(); this.pos++; }
    const ops = ['&>>', '&>', '<<<', '<<-', '<<', '<>', '<&', '<', '>>', '>&', '>|', '>!', '>'];
    const op = ops.find((item) => this.startsWith(item));
    if (!op || (op === '<' && this.at(1) === '(') || (op === '>' && this.at(1) === '(')) { this.pos = save; return null; }
    this.pos += op.length;
    this.skipBlanks();
    if (op === '<<' || op === '<<-') {
      const delimiterStart = this.pos;
      const word = this.readWord();
      if (!word) { this.error('The here-document has no delimiter.'); return { op, fd, target: null }; }
      const raw = this.text.slice(delimiterStart, this.pos);
      this.pending.push({ delimiter: raw.replace(/\\(.)/g, '$1').replace(/['"]/g, ''), strip: op === '<<-', pos: delimiterStart });
      this.heredocCount++;
      return { op, fd, target: word, heredoc: { quoted: /['"\\]/.test(raw) } };
    }
    const target = this.readWord();
    if (!target) this.error(`The redirection "${op}" has no target.`);
    return { op, fd, target };
  }

  parseSimple() {
    const start = this.pos, line = this.line();
    const assignments = [], words = [], redirects = [];
    for (;;) {
      this.skipBlanks();
      const c = this.at();
      if (c === undefined || c === '\n' || c === ';' || c === '|' || c === ')' || (c === '&' && this.at(1) !== '>')) break;
      if (c === '(' && words.length === 1 && this.at(1) === ')' || c === '(' && words.length === 1 && this.lookSpacedParens()) {
        const name = staticText(words[0]);
        if (name !== null && functionNameRe.test(name) && !assignments.length) {
          if (this.at(1) === ')') this.pos += 2; else this.skipSpacedParens();
          return this.parseFunctionBody([name], start, line);
        }
      }
      if (c === '(') { this.error('Unexpected "(".'); this.pos++; continue; }
      // zsh closes a "{" group with a "}" word also without a ";" before it: `die() { print "$*"; exit 1 }`.
      if ((words.length || assignments.length) && this.dialect === 'zsh' && this.braces > 0 && this.peekReserved('}')) break;
      const redirect = this.tryRedirect();
      if (redirect) { redirects.push(redirect); continue; }
      if ((c === '<' || c === '>') && this.at(1) !== '(') { this.error(`Unexpected "${c}".`); this.pos++; continue; }
      const wordStart = this.pos;
      if (!words.length) {
        const match = assignmentRe.exec(this.text.slice(this.pos, this.pos + 300));
        if (match) {
          this.pos += match[0].length;
          let value;
          if (this.at() === '(') { this.pos++; value = { array: this.readWordsUntil(')') }; }
          else value = this.readWord() ?? emptyWord(this.line());
          assignments.push({ name: match[1], index: match[2] || null, append: match[3] === '+', value, line: this.line(wordStart) });
          continue;
        }
      }
      const word = this.readWord();
      if (!word) { this.error(`Unexpected "${this.at()}".`); this.pos++; continue; }
      // `local a=(x y)` and `typeset -a a=(x y)` give an array value in bash and zsh.
      if (words.length && this.at() === '(' && /=$/.test(word.text) && declarationCommands.has(staticText(words[0]) ?? '')) { this.pos++; word.array = this.readWordsUntil(')'); }
      words.push(word);
      // bats: `@test "name" { ... }` is a test case with a body.
      if (this.dialect === 'bats' && words.length === 2 && staticText(words[0]) === '@test') {
        this.skipBlanks();
        if (this.peekReserved('{')) { const body = this.parseCommand(null); return { type: 'function', names: [staticText(words[1]) ?? words[1].text], body, bats: true, line, end: this.line(Math.max(start, this.pos - 1)) }; }
      }
    }
    if (!assignments.length && !words.length && !redirects.length) return null;
    return { type: 'simple', assignments, words, redirects, line, end: this.line(Math.max(start, this.pos - 1)) };
  }

  lookSpacedParens() {
    let i = this.pos + 1;
    while (this.text[i] === ' ' || this.text[i] === '\t') i++;
    return this.text[i] === ')';
  }

  /**
   * One word: literal text, quotes, parameter and command expansions, joined without blanks. `casePattern` stops at "|" and
   * ")", `test` reads the words of `[[ ]]`. Returns null when no word starts here.
   */
  readWord({ casePattern = false, test = false, regex = false } = {}) {
    const start = this.pos, line = this.line(), parts = [];
    let literal = '', parens = 0;
    const flush = () => { if (literal) { parts.push({ type: 'literal', value: literal }); literal = ''; } };
    while (this.pos < this.text.length) {
      const c = this.at();
      if (c === '\\') {
        if (this.at(1) === '\n') { this.pos += 2; continue; }
        if (this.at(1) === undefined) { this.pos++; break; }
        literal += this.at(1); this.pos += 2; continue;
      }
      if (c === '\'') { flush(); parts.push({ type: 'quoted', value: this.readSingle() }); continue; }
      if (c === '"') { flush(); parts.push({ type: 'dquoted', parts: this.readDouble() }); continue; }
      if (c === '`') { flush(); parts.push(this.readBackticks()); continue; }
      if (c === '$') { flush(); parts.push(this.readDollar()); continue; }
      if ((c === '<' || c === '>') && this.at(1) === '(' && !test) { flush(); this.pos += 2; parts.push({ type: 'process', body: this.parseSubstitution('process substitution') }); continue; }
      if (test) {
        if (c === ' ' || c === '\t' || c === '\n' || c === '\r') break;
        if (!regex && (this.startsWith('&&') || this.startsWith('||'))) break;
        if (!regex && c === ')' && parens === 0) break;
        if (c === '(') parens++;
        if (c === ')') parens--;
        literal += c; this.pos++; continue;
      }
      if (c === '(' && (literal || parts.length) && !casePattern && this.at(1) !== ')' && /[*?\]@!+)>]$|[*?[]|<[0-9]*-[0-9]*>/.test(literal)) {
        // A zsh glob qualifier such as `*.md(N)` or a ksh extended glob such as `@(a|b)` belongs to the word.
        literal += this.readBalanced('(', ')'); continue;
      }
      if (casePattern && c === '(' && (literal || parts.length)) { literal += this.readBalanced('(', ')'); continue; }
      // A zsh numeric glob such as `<->` or `<1-9>` is a word, not a redirection.
      if (c === '<' && this.dialect === 'zsh' && this.numericGlob()) { const glob = this.numericGlob(); literal += glob; this.pos += glob.length; continue; }
      if (metaChars.has(c) || c === '\r') break;
      if (casePattern && c === '|') break;
      literal += c; this.pos++;
    }
    flush();
    if (this.pos === start) return null;
    return { parts, text: this.text.slice(start, this.pos), line };
  }

  numericGlob() { return /^<[0-9]*-[0-9]*>/.exec(this.text.slice(this.pos, this.pos + 40))?.[0] ?? null; }

  readBalanced(open, close) {
    const start = this.pos;
    let depth = 0;
    while (this.pos < this.text.length) {
      const c = this.at();
      if (c === '\\') { this.pos += 2; continue; }
      if (c === open) depth++;
      else if (c === close) { depth--; if (depth === 0) { this.pos++; return this.text.slice(start, this.pos); } }
      else if (c === '\n') break;
      this.pos++;
    }
    this.error(`A "${close}" is missing.`, start);
    return this.text.slice(start, this.pos);
  }

  readSingle() {
    const start = this.pos;
    const end = this.text.indexOf('\'', this.pos + 1);
    if (end < 0) { this.error('A single quote is not closed.', start); this.pos = this.text.length; return this.text.slice(start + 1); }
    this.pos = end + 1;
    return this.text.slice(start + 1, end);
  }

  readDouble() {
    const start = this.pos, parts = [];
    let literal = '';
    const flush = () => { if (literal) { parts.push({ type: 'literal', value: literal }); literal = ''; } };
    this.pos++;
    while (this.pos < this.text.length) {
      const c = this.at();
      if (c === '"') { this.pos++; flush(); return parts; }
      if (c === '\\') {
        const next = this.at(1);
        if (next === '\n') { this.pos += 2; continue; }
        literal += '$`"\\'.includes(next) ? next : c + (next ?? ''); this.pos += 2; continue;
      }
      if (c === '$') { flush(); parts.push(this.readDollar(true)); continue; }
      if (c === '`') { flush(); parts.push(this.readBackticks()); continue; }
      if (c === '\n') { this.pos++; literal += c; continue; }
      literal += c; this.pos++;
    }
    this.error('A double quote is not closed.', start);
    flush();
    return parts;
  }

  readBackticks() {
    const start = this.pos;
    this.pos++;
    let inner = '';
    while (this.pos < this.text.length && this.at() !== '`') {
      if (this.at() === '\\' && '$`\\'.includes(this.at(1))) { inner += this.at(1); this.pos += 2; continue; }
      inner += this.at(); this.pos++;
    }
    if (this.at() !== '`') { this.error('A backquote is not closed.', start); return { type: 'command', body: list([]), text: inner }; }
    this.pos++;
    const nested = new Parser(inner, this.dialect);
    nested.depth = this.depth; nested.nodes = this.nodes;
    const body = nested.parseList(null);
    this.nodes = nested.nodes;
    const offset = this.line(start) - 1;
    shiftLines(body, offset);
    for (const error of nested.errors) this.error(error.message, start);
    return { type: 'command', body, text: inner };
  }

  parseSubstitution(construct) {
    const start = this.pos;
    const savedBraces = this.braces;
    this.braces = 0;
    const body = this.parseList(null);
    this.braces = savedBraces;
    this.skipNewlines();
    if (this.at() === ')') this.pos++;
    else { this.error(`The ${construct} has no ")".`, start); if (this.at() !== undefined) this.pos++; }
    return body;
  }

  /** `$name`, `${...}`, `$(...)`, `$((...))`, `$'...'` or a lone "$". */
  readDollar(inDouble = false) {
    const start = this.pos, next = this.at(1);
    if (next === '(' && this.at(2) === '(') {
      const save = this.pos;
      this.pos += 3;
      let depth = 0;
      while (this.pos < this.text.length) {
        const c = this.at();
        if (c === '(') depth++;
        else if (c === ')') { if (depth === 0 && this.at(1) === ')') { this.pos += 2; const text = this.text.slice(save + 3, this.pos - 2); return { type: 'arith', text, words: this.expansionsIn(text, save + 3) }; } depth--; }
        this.pos++;
      }
      this.pos = save + 2;
      return { type: 'command', body: this.parseSubstitution('command substitution'), text: this.text.slice(save, this.pos) };
    }
    if (next === '(') { this.pos += 2; const body = this.parseSubstitution('command substitution'); return { type: 'command', body, text: this.text.slice(start, this.pos) }; }
    if (next === '{') return this.readBraced(inDouble);
    // Inside double quotes, "$" before a quote is an ordinary character: "^Shared$".
    if ((next === '\'' || next === '"') && inDouble) { this.pos++; return { type: 'literal', value: '$' }; }
    if (next === '\'') { this.pos++; return { type: 'quoted', value: this.readSingle() }; }
    if (next === '"') { this.pos++; return { type: 'dquoted', parts: this.readDouble() }; }
    this.pos++;
    if (this.dialect === 'zsh' && (this.at() === '+' || this.at() === '#' || this.at() === '=' || this.at() === '~' || this.at() === '^') && /[A-Za-z_]/.test(this.at(1) ?? '')) {
      const flag = this.at(); this.pos++;
      const name = this.readName();
      return { type: 'param', name, op: flag === '+' ? 'set' : flag === '#' ? 'length' : null, text: this.text.slice(start, this.pos), subscript: this.readSubscript() };
    }
    const c = this.at();
    if (c !== undefined && /[A-Za-z_]/.test(c)) {
      const name = this.readName();
      return { type: 'param', name, op: null, text: this.text.slice(start, this.pos), subscript: this.dialect === 'zsh' ? this.readSubscript() : null };
    }
    if (c !== undefined && /[0-9@*#?$!\-]/.test(c)) { this.pos++; return { type: 'param', name: c, op: null, text: this.text.slice(start, this.pos) }; }
    return { type: 'literal', value: '$' };
  }

  readName() { const start = this.pos; while (/[A-Za-z0-9_]/.test(this.at() ?? '')) this.pos++; return this.text.slice(start, this.pos); }

  readSubscript() {
    if (this.at() !== '[') return null;
    const text = this.readBalanced('[', ']');
    return text.slice(1, -1);
  }

  /** `${...}`: the name, the zsh flags and modifiers, and an operator with its word, for the static evaluation. */
  readBraced(inDouble = false) {
    const start = this.pos;
    this.pos += 2;
    let depth = 1;
    const innerStart = this.pos;
    const nested = [];
    while (this.pos < this.text.length && depth > 0) {
      const c = this.at();
      if (c === '\\') { this.pos += 2; continue; }
      // Inside double quotes, a single quote in the operand is an ordinary character: "${name:-don't}".
      if (c === '\'' && !inDouble) { this.readSingle(); continue; }
      if (c === '"') { nested.push({ type: 'dquoted', parts: this.readDouble() }); continue; }
      if (c === '$') { nested.push(this.readDollar(inDouble)); continue; }
      if (c === '`') { nested.push(this.readBackticks()); continue; }
      if (c === '{') depth++;
      if (c === '}') { depth--; if (depth === 0) break; }
      this.pos++;
    }
    if (depth > 0) { this.error('A "${" expansion has no "}".', start); return { type: 'param', name: null, op: 'unknown', text: this.text.slice(start, this.pos), nested }; }
    const inner = this.text.slice(innerStart, this.pos);
    this.pos++;
    return { ...describeBraced(inner, this.dialect, (text, offset) => this.subWord(text, innerStart + offset, inDouble)), text: this.text.slice(start, this.pos), nested };
  }

  /** Parses `text` (a slice at `offset` of the file) as one word, for the operand of an expansion. */
  subWord(text, offset, inDouble) {
    const save = this.pos, savedErrors = this.errors.length;
    this.pos = offset;
    const end = offset + text.length;
    const parts = [];
    let literal = '';
    const flush = () => { if (literal) { parts.push({ type: 'literal', value: literal }); literal = ''; } };
    while (this.pos < end) {
      const c = this.at();
      if (c === '\\') { literal += this.at(1) ?? ''; this.pos += 2; continue; }
      if (c === '\'' && !inDouble) { flush(); parts.push({ type: 'quoted', value: this.readSingle() }); continue; }
      if (c === '"') { flush(); parts.push({ type: 'dquoted', parts: this.readDouble() }); continue; }
      if (c === '$') { flush(); parts.push(this.readDollar(inDouble)); continue; }
      if (c === '`') { flush(); parts.push(this.readBackticks()); continue; }
      literal += c; this.pos++;
    }
    flush();
    this.pos = save;
    this.errors.length = savedErrors;
    return { parts, text, line: this.line(offset) };
  }
}

const declarationCommands = new Set(['local', 'typeset', 'declare', 'export', 'readonly', 'integer', 'float']);

const emptyWord = (line) => ({ parts: [], text: '', line });

/** The parts of a `${...}` text: zsh flags `(...)`, the name, a subscript, modifiers such as `:A:h`, and an operator. */
function describeBraced(inner, dialect, word) {
  let rest = inner, flags = null;
  const flagMatch = dialect === 'zsh' ? /^\(([^)]*)\)/.exec(rest) : null;
  if (flagMatch) { flags = flagMatch[1]; rest = rest.slice(flagMatch[0].length); }
  // `${${x%/*}:h}` (zsh) and other nested forms have no plain name, so the static evaluation leaves them unknown.
  if (rest.startsWith('$')) return { type: 'param', name: null, op: 'nested', flags, subscript: null, modifiers: [] };
  let prefix = null;
  if (/^[#!+=~^]/.test(rest) && rest.length > 1 && !/^#[}]?$/.test(rest)) { prefix = rest[0]; rest = rest.slice(1); }
  if (prefix === '!') return { type: 'param', name: null, op: 'indirect', flags, subscript: null, modifiers: [] };
  const nameMatch = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!\-])/.exec(rest);
  const name = nameMatch ? nameMatch[0] : null;
  let offset = inner.length - rest.length + (name?.length ?? 0);
  rest = rest.slice(name?.length ?? 0);
  let subscript = null;
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']');
    if (close > 0) { subscript = rest.slice(1, close); rest = rest.slice(close + 1); offset += close + 1; }
  }
  const modifiers = [];
  if (dialect === 'zsh') {
    let match;
    while ((match = /^:([AaPhtre]|[hHtT][0-9]+)(?![-=?+])/.exec(rest))) { modifiers.push(match[1]); rest = rest.slice(match[0].length); offset += match[0].length; }
  }
  const opMatch = /^(:-|:=|:\?|:\+|-|=|\?|\+|%%|%|##|#|\/\/|\/#|\/%|\/|\^\^|\^|,,|,|:)/.exec(rest);
  if (prefix && prefix !== '#' && prefix !== '+') return { type: 'param', name, op: 'unknown', flags, subscript, modifiers };
  if (!opMatch) return { type: 'param', name, op: prefix === '#' ? 'length' : prefix === '+' ? 'set' : rest ? 'unknown' : null, flags, subscript, modifiers };
  const op = opMatch[0], argText = rest.slice(op.length), argOffset = offset + op.length;
  return { type: 'param', name, op: prefix ? 'unknown' : op, flags, subscript, modifiers, arg: word(argText, argOffset) };
}

function shiftLines(node, offset) {
  if (!offset || node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) shiftLines(item, offset); return; }
  for (const key of ['line', 'end']) if (typeof node[key] === 'number') node[key] += offset;
  for (const value of Object.values(node)) if (value && typeof value === 'object') shiftLines(value, offset);
}

/** The text of a word without quotes when it has no expansion, else null. */
export function staticText(word) {
  if (!word) return null;
  let text = '';
  for (const part of word.parts) {
    if (part.type === 'literal' || part.type === 'quoted') text += part.value;
    else if (part.type === 'dquoted') {
      for (const inner of part.parts) { if (inner.type === 'literal' || inner.type === 'quoted') text += inner.value; else return null; }
    } else return null;
  }
  return text;
}

export { reservedEnds };
