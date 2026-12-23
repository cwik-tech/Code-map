// Static Terraform declarations and references. Keep identifiers and repository links only.
import { posix } from 'node:path';
import { boundedInputs } from './contracts/inputs.mjs';

export const privateTerraform = (path) => /(?:^|\/)\.terraform(?:\/|$)|(?:^|\.)tf(?:vars|state)(?:\.|$)|(?:^|\/)terraform\.tfstate\.d\//i.test(path);
export const terraformConfig = (path) => /\.tf(?:\.json)?$/.test(path);
export const terraformPath = (path) => terraformConfig(path) && !/(^|\/)\.|(^|\/)node_modules\//.test(path);
const identifier = /^[a-zA-Z_][\w-]*$/;
const labels = new Map([['variable', 1], ['output', 1], ['module', 1], ['resource', 2], ['data', 2], ['provider', 1]]);
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function declaration(kind, names, line) {
  const prefix = kind === 'variable' ? 'var.' : kind === 'resource' ? '' : kind + '.';
  return { kind, name: prefix + names.join('.'), line };
}

// Match an outer HCL string without mistaking quoted arguments inside a template for code.
function stringEnd(text, start) {
  const stack = ['"'];
  for (let i = start + 1; i < text.length; i++) {
    const char = text[i];
    if (stack.at(-1) === '"') {
      if (char === '\\') i++;
      else if (char === '\n') return -1;
      else if (char === '"') { stack.pop(); if (!stack.length) return i + 1; }
      else if ((char === '$' || char === '%') && text[i + 1] === char) i++;
      else if ((char === '$' || char === '%') && text[i + 1] === '{') { stack.push('}'); i++; }
    } else if (char === '"') stack.push('"');
    else if (char === '{') stack.push('}');
    else if (char === '}') stack.pop();
  }
  return -1;
}

// The lexer skips comment and heredoc contents. Strings contribute simple interpolations only.
function native(text, file) {
  const token = /\s+|#[^\n]*|\/\/[^\n]*|\/\*[\s\S]*?\*\/|<<-?([\w-]+)[ \t]*\r?\n|[a-zA-Z_][\w-]*|./gy;
  const stack = [], pairs = { '}': '{', ']': '[', ')': '(' };
  let line = 1, header = [], block, previous = '', before = '', match;
  while ((match = token.exec(text))) {
    let [word, delimiter] = match;
    const start = line;
    if (word === '"') {
      const end = stringEnd(text, match.index);
      if (end < 0) return 'unclosed-token';
      token.lastIndex = end;
      word = text.slice(match.index, end);
    }
    if (delimiter) {
      const end = new RegExp('^[ \\t]*' + delimiter + '[ \\t]*\\r?$', 'gm');
      end.lastIndex = token.lastIndex;
      const close = end.exec(text);
      if (!close) return 'unclosed-heredoc';
      token.lastIndex = end.lastIndex;
      word = text.slice(match.index, token.lastIndex);
    }
    line += word.split('\n').length - 1;
    if (/^(?:\s|#|\/\/|\/\*)/.test(word)) continue;
    if (word === '"' || word === '/' && text[match.index + 1] === '*') return 'unclosed-token';
    if (!stack.length) {
      if (word !== '{') {
        if (header.length >= 3 || !identifier.test(word.replace(/^"|"$/g, ''))) return 'unsupported-header';
        header.push({ value: word.replace(/^"|"$/g, ''), line: start });
        continue;
      }
      const kind = header[0]?.value;
      if (!kind || labels.has(kind) && labels.get(kind) !== header.length - 1) return 'unsupported-header';
      block = labels.has(kind) ? declaration(kind, header.slice(1).map((part) => part.value), header[0].line) : null;
      if (block) file.symbols.push(block);
      header = [];
    }
    if (stack.length === 1 && block?.kind === 'module' && before === 'source' && previous === '=') {
      moduleSource(file, block, word.startsWith('"') ? word.slice(1, -1) : null);
    }
    if (before === 'var' || before === 'module') {
      if (previous === '.' && identifier.test(word)) file.refs.push({ name: before + '.' + word, line: start });
    }
    if (word.startsWith('"')) interpolations(file, word, start);
    if (['{', '[', '('].includes(word)) stack.push(word);
    if (Object.hasOwn(pairs, word) && stack.pop() !== pairs[word]) return 'unbalanced';
    before = previous;
    previous = previous === '.' && (word === 'var' || word === 'module') ? '' : word;
  }
  return stack.length || header.length ? 'unbalanced' : null;
}

function interpolations(file, text, line) {
  for (const match of text.matchAll(/(?<!\$)\$\{\s*((?:var|module)\.[a-zA-Z_][\w-]*)\s*(?=[.}\[])/g)) {
    file.refs.push({ name: match[1], line });
  }
}

function moduleSource(file, symbol, source) {
  const local = typeof source === 'string' && /^\.\.?\/[\w./-]+$/.test(source);
  const target = local ? posix.join(posix.dirname(file.path), source).replace(/\/$/, '') : null;
  if (target && !/^\.\.(?:\/|$)/.test(target)) file.links.push({ ...symbol, target });
  else file.external++;
}

function json(text, file) {
  let root;
  try { root = JSON.parse(text); } catch { return 'invalid-json'; }
  if (!record(root)) return 'unsupported-json';
  for (const [kind, count] of labels) {
    if (!Object.hasOwn(root, kind)) continue;
    if (!record(root[kind])) return 'unsupported-json';
    for (const [first, value] of Object.entries(root[kind])) {
      if (!identifier.test(first) || !record(value)) return 'unsupported-json';
      const entries = count === 1 ? [[first, value]] : Object.entries(value);
      for (const [last, body] of entries) {
        if (!identifier.test(last) || !record(body)) return 'unsupported-json';
        const symbol = declaration(kind, count === 1 ? [first] : [first, last], null);
        file.symbols.push(symbol);
        if (kind === 'module') moduleSource(file, symbol, body.source);
      }
    }
  }
  const pending = [root];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === 'string') interpolations(file, value, null);
    if (record(value) || Array.isArray(value)) {
      for (const [key, child] of Object.entries(value)) if (key !== '//') pending.push(child);
    }
  }
  return null;
}

export function parseTerraform(path, text) {
  if (/(^|\/|_)override\.tf(?:\.json)?$/.test(path)) return { path, state: 'UNKNOWN', reason: 'override' };
  const file = { path, symbols: [], refs: [], links: [], external: 0, bytes: Buffer.byteLength(text), lines: text.split('\n').length };
  const reason = path.endsWith('.json') ? json(text, file) : native(text, file);
  if (reason) return { path, state: 'UNKNOWN', reason };
  return { ...file, state: 'SCANNED' };
}

/** A directory is one module. An incomplete directory cannot prove a reference missing. */
export function terraformFacts(inputs, ignored = () => false) {
  const unknown = inputs.filter((file) => file.state === 'UNKNOWN');
  const files = [];
  const modules = new Map(), issues = [];
  for (const file of inputs) {
    const dir = posix.dirname(file.path);
    if (!modules.has(dir)) modules.set(dir, { names: new Map(), files: [], complete: true });
    const owner = modules.get(dir);
    if (file.state === 'UNKNOWN') { owner.complete = false; continue; }
    owner.files.push(file.path);
    files.push({ ...file, imports: [] });
    for (const symbol of file.symbols) {
      const first = owner.names.get(symbol.name);
      if (first && symbol.kind !== 'provider') issues.push({ rule: 'TF-DUPLICATE', path: file.path, ...symbol, first });
      else owner.names.set(symbol.name, { path: file.path, line: symbol.line });
    }
  }
  let localLinks = 0;
  for (const file of files) {
    const owner = modules.get(posix.dirname(file.path));
    if (!owner.complete) continue;
    for (const ref of file.refs) {
      if (!owner.names.has(ref.name)) issues.push({ rule: 'TF-UNDECLARED', path: file.path, ...ref });
    }
    for (const link of file.links) {
      const child = modules.get(link.target);
      if (!child && ignored(posix.join(link.target, 'main.tf'))) { file.external++; continue; }
      if (!child) issues.push({ rule: 'TF-MODULE-MISSING', path: file.path, ...link });
      else { file.imports.push(...child.files); localLinks++; }
    }
    file.imports = [...new Set(file.imports)].sort();
  }
  const summary = { files: inputs.length, modules: modules.size, localLinks, issues: issues.length,
    declarations: files.reduce((total, file) => total + file.symbols.length, 0),
    externalModules: files.reduce((total, file) => total + file.external, 0), unknown,
    limits: ['Partial syntax only. No evaluation, installation, provider checks or validation.',
      'Only simple var and module references, literal local sources and common labeled blocks. Heredocs and complex templates can hide references.'] };
  return { summary, files, issues };
}

/** Collect bounded regular configuration files without following links. */
export function collectTerraform(paths, reader, ignored = () => false) {
  const inputs = boundedInputs(paths, reader, (path) => terraformPath(path) && !ignored(path), parseTerraform);
  return inputs.length ? terraformFacts(inputs, ignored) : null;
}
