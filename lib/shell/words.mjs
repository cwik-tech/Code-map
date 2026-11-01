// Words of the shell parser: quotes, parameter and command expansions, here-document and other redirections. These are
// methods of the parser in lib/shell/parse.mjs, which adds them to its prototype.

import { shiftLines } from './walk.mjs';

export const metaChars = new Set([' ', '\t', '\n', ';', '&', '|', '(', ')', '<', '>']);
const list = (items) => ({ type: 'list', items });

export const wordMethods = {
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
  },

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
      if (c === '(' && (literal || parts.length) && !casePattern && this.at(1) !== ')' && !/=$/.test(literal) && (this.dialect === 'zsh' || /[*?\]@!+)>]$|[*?[]|<[0-9]*-[0-9]*>/.test(literal))) {
        // A zsh glob qualifier such as `*.md(N)` or `"$1"(Nmw+1)`, or a ksh extended glob such as `@(a|b)`, belongs to the word.
        // In zsh a "(" right after word text starts no other construct, except the "()" of a function definition and the
        // array value of `local name=(...)`.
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
  },

  numericGlob() { return /^<[0-9]*-[0-9]*>/.exec(this.text.slice(this.pos, this.pos + 40))?.[0] ?? null; },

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
  },

  readSingle() {
    const start = this.pos;
    const end = this.text.indexOf('\'', this.pos + 1);
    if (end < 0) { this.error('A single quote is not closed.', start); this.pos = this.text.length; return this.text.slice(start + 1); }
    this.pos = end + 1;
    return this.text.slice(start + 1, end);
  },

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
  },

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
    const nested = new this.constructor(inner, this.dialect);
    nested.depth = this.depth; nested.nodes = this.nodes;
    const body = nested.parseList(null);
    this.nodes = nested.nodes;
    const offset = this.line(start) - 1;
    shiftLines(body, offset);
    for (const error of nested.errors) this.error(error.message, start);
    return { type: 'command', body, text: inner };
  },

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
  },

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
  },

  readName() { const start = this.pos; while (/[A-Za-z0-9_]/.test(this.at() ?? '')) this.pos++; return this.text.slice(start, this.pos); },

  readSubscript() {
    if (this.at() !== '[') return null;
    const text = this.readBalanced('[', ']');
    return text.slice(1, -1);
  },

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
  },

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
  },
};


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
