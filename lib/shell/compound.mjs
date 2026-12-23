// Compound commands of the shell parser: groups, if, loops, case, functions, arithmetic and `[[ ]]` tests. These are methods
// of the parser in lib/shell/parse.mjs, which adds them to its prototype.
import { metaChars } from './words.mjs';
import { staticText } from './walk.mjs';

const nameRe = /^[A-Za-z_][A-Za-z0-9_]*$/;
const list = (items) => ({ type: 'list', items });

export const compoundMethods = {
  parseGroup() {
    const start = this.pos;
    this.pos++;
    this.braces++;
    const body = this.parseList(['}']);
    this.braces--;
    this.expectWord('}', '"{" group', start);
    return { type: 'group', body };
  },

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
  },

  parseLoop() {
    const start = this.pos, kind = this.peekReserved('while') ? 'while' : 'until';
    this.pos += kind.length;
    // zsh also has the short form `while [[ -e x ]] { ... }`, so a "{" group ends the condition there.
    const condition = this.parseList(this.dialect === 'zsh' ? ['do', '{'] : ['do']);
    const body = this.parseDoBody(start, `"${kind}" loop`);
    return { type: 'loop', kind, condition, body };
  },

  /** `do ... done`, or a zsh `{ ... }` body. */
  parseDoBody(start, construct) {
    this.skipSeparators();
    if (this.dialect === 'zsh' && this.peekReserved('{')) return this.parseGroup().body;
    if (!this.expectWord('do', construct, start)) return list([]);
    const body = this.parseList(['done']);
    this.expectWord('done', construct, start);
    return body;
  },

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
      // zsh can also set positional parameters: `for 1 2 in $pairs`.
      if (!(nameRe.test(name) || (this.dialect === 'zsh' && /^[0-9]+$/.test(name))) || name === 'in' || name === 'do') break;
      variables.push(name); this.pos += name.length;
      if (this.dialect !== 'zsh') break;
    }
    if (!variables.length) this.error(`The "${keyword}" loop has no variable name.`, start);
    let words = null;
    this.skipBlanks();
    if (this.at() === '(' && this.dialect === 'zsh') {
      this.pos++;
      words = this.readWordsUntil(')');
      // `foreach c (a b); do ... done` has a separator before its body.
      const save = this.pos;
      this.skipSeparators();
      if (!this.peekReserved('do') && !this.peekReserved('{')) this.pos = save;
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
  },

  parseRepeat() {
    const start = this.pos;
    this.pos += 'repeat'.length;
    this.skipBlanks();
    const count = this.readWord();
    this.skipBlanks();
    if (this.peekReserved('do') || this.peekReserved('{') || this.at() === '\n' || this.at() === ';') return { type: 'for', kind: 'repeat', variables: [], words: count ? [count] : [], body: this.parseDoBody(start, '"repeat" loop') };
    const body = this.parseCommand(null);
    return { type: 'for', kind: 'repeat', variables: [], words: count ? [count] : [], body: list(body ? [{ type: 'andor', first: { type: 'pipeline', negated: false, commands: [body] }, rest: [], background: false, line: body.line }] : []) };
  },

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
  },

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
  },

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
  },

  /** `()` with blanks between the parentheses: `name ( ) { ... }`. */
  skipSpacedParens() {
    const save = this.pos;
    this.pos++;
    this.skipBlanks();
    if (this.at() === ')') { this.pos++; return true; }
    this.pos = save;
    return false;
  },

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
  },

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
  },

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
  },

  /** `[[ ... ]]`: words and the && and || operators that join its tests. */
  parseTest() {
    const start = this.pos;
    this.pos += 2;
    const words = [];
    let operators = 0, regex = false, pattern = false;
    for (;;) {
      this.skipBlanks();
      if (this.at() === '\n') { this.pos++; continue; }
      if (this.at() === undefined) { this.error('The "[[" test has no "]]".', start); break; }
      if (this.startsWith(']]') && (this.text[this.pos + 2] === undefined || metaChars.has(this.text[this.pos + 2]) || this.text[this.pos + 2] === '\r')) { this.pos += 2; break; }
      if (this.startsWith('&&') || this.startsWith('||')) { operators++; regex = false; pattern = false; this.pos += 2; continue; }
      if (!regex && !(pattern && (this.at() === '(' || (this.at() === '!' && this.at(1) === '('))) && (this.at() === '(' || this.at() === ')' || this.at() === '!')) { this.pos++; continue; }
      const word = this.readWord({ test: true, regex });
      if (!word) { this.pos++; continue; }
      regex = word.text === '=~';
      pattern = word.text === '==' || word.text === '=' || word.text === '!=';
      words.push(word);
    }
    return { type: 'test', words, operators };
  },
};
