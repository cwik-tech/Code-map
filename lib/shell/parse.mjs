// A bounded, read-only parser for POSIX sh, bash and zsh scripts. It builds a syntax tree from the text and runs no shell.
// It covers the grammar that the facts need: commands, words with quotes and expansions, functions, compound commands,
// here-documents and test commands. A construct that it cannot close becomes a syntax error, and the parse continues.

import { compoundMethods } from './compound.mjs';
import { metaChars, wordMethods } from './words.mjs';
import { emptyWord, staticText } from './walk.mjs';

export { staticText };
export const shellLimits = { bytes: 1024 * 1024, depth: 64, nodes: 200000 };

const declarationCommands = new Set(['local', 'typeset', 'declare', 'export', 'readonly', 'integer', 'float']);
const assignmentRe = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?(\+?)=/;
const functionNameRe = /^[^\s'"`$|&;()<>\\]+$/;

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
    if (c === '(' && this.at(1) === '(' && this.at(2) !== '(') command = this.parseArithmeticCommand(); // `((( a )) && b)` is a subshell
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

}

Object.assign(Parser.prototype, compoundMethods, wordMethods);
