// Static values of shell words, for the paths that a script sources or runs. A value is a string, or null when it depends on
// the run: the environment, the working folder, command output or arguments. A path that starts from the script's own
// location is a repository path and starts with `root`. No command runs.
import { posix } from 'node:path';
import { staticText } from './walk.mjs';

/** The marker at the start of a value that is a path from the repository root. */
export const root = '\u0000';
const maxDepth = 12;

/**
 * An evaluator for the words of the script at `path` (a repository path). `assignments` comes from shellFacts. A value at the
 * top level uses the last top-level assignment before it. A value in a function uses its own earlier assignments, then the
 * top-level ones when they agree.
 */
export function createEvaluator({ path, dialect, assignments }) {
  const byName = new Map();
  for (const item of assignments) byName.set(item.name, [...(byName.get(item.name) ?? []), item]);
  const self = root + path;

  const valueOf = (item, depth) => item.value ? word(item.value, { seq: item.seq, unit: item.unit }, depth + 1) : null;
  // The value after the last assignment before the use. An assignment under a condition can leave the earlier value, so both
  // values must agree. No assignment before the use leaves the environment value, which is unknown.
  const settled = (list, depth) => {
    if (!list.length) return null;
    const value = valueOf(list.at(-1), depth);
    return !list.at(-1).conditional || settled(list.slice(0, -1), depth) === value ? value : null;
  };
  const lookup = (name, at, depth) => {
    const all = byName.get(name) ?? [];
    if (at.unit !== null) {
      const own = all.filter((item) => item.unit === at.unit && item.seq < at.seq);
      if (own.length) return settled(own, depth);
      if (all.some((item) => item.unit !== null && !item.local)) return null; // another function can set it before this call
      const values = [...new Set(all.filter((item) => item.unit === null).map((item) => valueOf(item, depth)))];
      return values.length === 1 ? values[0] : null;
    }
    return settled(all.filter((item) => item.unit === null && item.seq < at.seq), depth);
  };

  const special = (part, at) => {
    if (part.name === '0') return dialect === 'zsh' && at.unit !== null ? null : self; // zsh sets $0 to the function name in a function
    if (part.name === 'BASH_SOURCE' && (!part.subscript || part.subscript === '0' || part.subscript === '@')) return self;
    if (dialect === 'bats' && part.name === 'BATS_TEST_DIRNAME') return dirname(self);
    if (part.flags === '%' && part.op === ':-' && /^%[xN]$/.test(staticText(part.arg) ?? '')) return self; // zsh ${(%):-%x}
    return undefined;
  };

  const param = (part, at, depth) => {
    if (!part.name && !(part.flags === '%' && part.op === ':-')) return null;
    if (['unknown', 'nested', 'indirect', 'length', 'set', ':', '/', '//', '/#', '/%', '^', '^^', ',', ',,'].includes(part.op)) return null;
    if (part.flags && part.flags !== '%') return null;
    let value = special(part, at);
    // $HOME is outside the repository. "~" keeps that known, so the path is not an unresolved repository path.
    if (value === undefined && part.name === 'HOME' && !byName.has('HOME')) value = '~';
    if (value === undefined) value = /^[0-9@*#?$!\-]$/.test(part.name) || part.subscript ? null : lookup(part.name, at, depth);
    // A modifier of an unknown value, also an unknown value in the middle of a chain such as ${d:A:h}, stays unknown.
    for (const modifier of part.modifiers ?? []) if (value !== null) value = modify(value, modifier);
    switch (part.op) {
      case null: case undefined: return value;
      case ':-': case ':=': return value !== null && value !== '' ? value : word(part.arg, at, depth + 1);
      case '-': case '=': return value !== null ? value : word(part.arg, at, depth + 1);
      case ':?': case '?': return value;
      case ':+': return value === null ? null : value === '' ? '' : word(part.arg, at, depth + 1);
      case '+': return value === null ? null : word(part.arg, at, depth + 1);
      case '%': case '%%': case '#': case '##': {
        const pattern = word(part.arg, at, depth + 1);
        return value === null || pattern === null ? null : strip(value, pattern, part.op);
      }
      default: return null;
    }
  };

  const substitution = (body, at, depth) => {
    const words = singleCommand(body);
    if (!words) {
      const [first, second] = cdThenPwd(body);
      return first ? word(first, at, depth + 1) : second;
    }
    const name = staticText(words[0]), args = words.slice(1).filter((item) => !/^-/.test(staticText(item) ?? '') || staticText(item) === '-');
    if (name === 'dirname' && args.length === 1) { const value = word(args[0], at, depth + 1); return value === null ? null : dirname(value); }
    if (name === 'basename' && args.length === 1) { const value = word(args[0], at, depth + 1); return value === null ? null : posix.basename(value.replace(root, '')); }
    if ((name === 'realpath' || name === 'grealpath' || (name === 'readlink' && words.some((item) => /^-[a-zA-Z]*f/.test(staticText(item) ?? '')))) && args.length === 1) return word(args[0], at, depth + 1);
    if (name === 'git' && words.some((item) => staticText(item) === '--show-toplevel')) return root + '.';
    return null;
  };

  const part = (item, at, depth) => {
    switch (item.type) {
      case 'literal': case 'quoted': return item.value;
      case 'dquoted': return join(item.parts.map((inner) => part(inner, at, depth)));
      case 'param': return param(item, at, depth);
      case 'command': return substitution(item.body, at, depth);
      default: return null;
    }
  };

  const word = (value, at, depth = 0) => {
    if (!value || depth > maxDepth) return null;
    // A leading "~" is the home folder, outside the repository: the value stays known and names no repository path.
    if (value.parts[0]?.type === 'literal' && /^~/.test(value.parts[0].value)) return '~';
    return join(value.parts.map((item) => part(item, at, depth)));
  };

  return (value, at) => word(value, at);
}

const join = (values) => values.some((value) => value === null) ? null : values.join('');

/** zsh history modifiers: A, a and P give the absolute path, h the folder, t the last part, r the path without extension. */
function modify(value, modifier) {
  if ('AaP'.includes(modifier)) return value.startsWith(root) ? root + posix.normalize(value.slice(1)) : value.startsWith('/') ? posix.normalize(value) : null;
  if (modifier === 'h') return dirname(value);
  if (modifier === 't') return posix.basename(value.replace(root, ''));
  if (modifier === 'r') return value.replace(/\.[^./]*$/, '');
  if (modifier === 'e') return /\.([^./]*)$/.exec(value)?.[1] ?? '';
  return null;
}

function dirname(value) {
  if (value.startsWith(root)) return root + posix.dirname(value.slice(1));
  return posix.dirname(value);
}

/** `${value%pattern}` and the other three forms, with a glob pattern of literal characters, "*" and "?". */
function strip(value, pattern, op) {
  const marked = value.startsWith(root), text = marked ? value.slice(1) : value;
  const full = new RegExp(`^(?:${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')})$`, 's');
  let result = text;
  if (op === '%') { for (let index = text.length; index >= 0; index--) if (full.test(text.slice(index))) { result = text.slice(0, index); break; } }
  else if (op === '%%') { for (let index = 0; index <= text.length; index++) if (full.test(text.slice(index))) { result = text.slice(0, index); break; } }
  else if (op === '#') { for (let index = 0; index <= text.length; index++) if (full.test(text.slice(0, index))) { result = text.slice(index); break; } }
  else for (let index = text.length; index >= 0; index--) if (full.test(text.slice(0, index))) { result = text.slice(index); break; }
  return marked ? root + result : result;
}

/** The words of a body that is one simple command, else null. */
function singleCommand(body) {
  if (body?.items?.length !== 1) return null;
  const item = body.items[0];
  if (item.rest.length || item.first.commands.length !== 1 || item.first.negated) return null;
  const command = item.first.commands[0];
  return command.type === 'simple' && !command.assignments.length && command.words.length ? command.words : null;
}

/** `cd X && pwd`, `cd X; pwd` and `cd -P X && pwd -P`: [the word X, null], else [null, null]. */
function cdThenPwd(body) {
  const commands = [];
  for (const item of body?.items ?? []) {
    if (item.first.commands.length !== 1) return [null, null];
    commands.push(item.first.commands[0], ...item.rest.map((link) => link.op === '&&' && link.pipeline.commands.length === 1 ? link.pipeline.commands[0] : null));
  }
  if (commands.length !== 2 || commands.some((command) => command?.type !== 'simple')) return [null, null];
  const [cd, pwd] = commands.map((command) => command.words);
  if (staticText(cd[0]) !== 'cd' || staticText(pwd[0]) !== 'pwd') return [null, null];
  const targets = cd.slice(1).filter((item) => !/^-[LP]$/.test(staticText(item) ?? ''));
  return targets.length === 1 ? [targets[0], null] : [null, null];
}

/**
 * The repository paths that a value can name, best first. A root-marked value is one path. A relative value depends on the
 * working folder, so it gives the path from the script's folder and the path from the repository root. An absolute value
 * names no repository path.
 */
export function repositoryCandidates(value, from) {
  if (value === null || value === '') return [];
  if (value.startsWith(root)) {
    if (value.indexOf(root, 1) >= 0) return [];
    const path = posix.normalize(value.slice(1));
    return path.startsWith('../') || path === '..' ? [] : [path === '.' ? '' : path];
  }
  if (value.includes(root) || value.startsWith('/') || value.startsWith('~')) return [];
  const own = posix.normalize(posix.join(posix.dirname(from), value)), top = posix.normalize(value);
  return [...new Set([own, top])].filter((path) => !path.startsWith('../') && path !== '..');
}
