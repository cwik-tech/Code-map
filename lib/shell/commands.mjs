// What one shell command does: a `source`, a run of a script, a call of a function, a tool or a builtin, and the "path#name"
// references that it reaches. Static only: the values come from lib/shell/evaluate.mjs, and no command runs.
import { dispatched } from './dispatch.mjs';
import { repositoryCandidates, root } from './evaluate.mjs';
import { scriptUnit } from './facts.mjs';
import { staticText } from './walk.mjs';

const callDepth = 4;

const builtins = new Set(['.', ':', '[', 'alias', 'bg', 'bind', 'break', 'builtin', 'caller', 'cd', 'command', 'compgen', 'complete', 'compopt', 'continue', 'declare', 'dirs',
  'disown', 'echo', 'enable', 'eval', 'exec', 'exit', 'export', 'false', 'fc', 'fg', 'getopts', 'hash', 'help', 'history', 'jobs', 'kill', 'let', 'local', 'logout', 'mapfile',
  'popd', 'printf', 'pushd', 'pwd', 'read', 'readarray', 'readonly', 'return', 'set', 'shift', 'shopt', 'source', 'suspend', 'test', 'times', 'trap', 'true', 'type', 'typeset',
  'ulimit', 'umask', 'unalias', 'unset', 'wait', 'print', 'autoload', 'bindkey', 'compdef', 'emulate', 'integer', 'float', 'noglob', 'nocorrect', 'setopt', 'unsetopt', 'whence',
  'where', 'which', 'zmodload', 'zparseopts', 'zstyle', 'functions', 'unfunction', 'disable', 'rehash', 'vared', 'zle', 'zformat', 'sched', 'echoti', 'limit', 'unlimit', 'pushln', 'run']);
// Wrappers run the command after their options. Each one lists its options that take a value.
const wrappers = { exec: ['-a'], command: [], builtin: [], nohup: [], noglob: [], nocorrect: [], time: [], env: ['-u', '--unset', '-C', '--chdir'], nice: ['-n', '--adjustment'],
  timeout: ['-s', '--signal', '-k', '--kill-after'], sudo: ['-u', '-g', '-C', '-h', '-p', '-U', '-r', '-t', '-D', '-R', '-T'], stdbuf: ['-i', '-o', '-e'], caffeinate: ['-t', '-w'],
  taskpolicy: ['-c', '-d', '-g', '-p', '-t', '-l'] };
const shells = new Set(['sh', 'bash', 'zsh', 'ksh', 'dash', 'bats', 'mksh', 'ash']);
const interpreters = new Set([...shells, 'node', 'python', 'python3', 'bun', 'deno', 'tsx', 'ts-node', 'ruby', 'perl']);
// Options of these programs that take a value, so that the value is not the script.
const valueOptions = { shell: new Set(['-o', '+o', '-O', '+O']), node: new Set(['--input-type', '-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '--conditions', '-C']) };

/** The repository file that a word names: { target, specifier, value, rooted }. `target` is null when no file matches. */
export function pathTarget(script, word, command, all, { batsLoad = false } = {}) {
  if (!word) return { target: null, specifier: null, value: null, rooted: false };
  const value = script.evaluate(word, { seq: command.seq, unit: command.unit });
  const candidates = repositoryCandidates(value, script.path);
  let target = candidates.find((path) => all.has(path)) ?? null;
  if (!target && batsLoad && value !== null && !/\.bash$/i.test(value)) {
    target = repositoryCandidates(`${value}.bash`, script.path).find((path) => all.has(path)) ?? null;
  }
  const rooted = value !== null && value.startsWith(root);
  return { target, value, rooted, specifier: value === null ? null : rooted ? candidates[0] ?? value.slice(1) : value };
}

/** The value of an argument word, with "$1", "$@" and "$*" taken from the helper call in `binding`. */
export function argumentValue(script, word, command, binding) {
  if (!word) return null;
  const part = word.parts.length === 1 ? (word.parts[0].type === 'dquoted' && word.parts[0].parts.length === 1 ? word.parts[0].parts[0] : word.parts[0]) : null;
  if (part?.type === 'param' && binding && !part.op) {
    if (/^[1-9]$/.test(part.name)) return binding[part.name] ? argumentValue(script, binding[part.name], command, null) : null;
    if (part.name === '@' || part.name === '*') return binding['@']?.[0] ? argumentValue(script, binding['@'][0], command, null) : null;
  }
  return staticText(word) ?? script.evaluate(word, { seq: command.seq, unit: command.unit });
}

/** The words of a call with "$1", "$@" and "$*" replaced from the outer helper call in `binding`. */
function boundWords(words, binding) {
  if (!binding) return words;
  return words.flatMap((word) => {
    const part = word.parts.length === 1 ? (word.parts[0].type === 'dquoted' && word.parts[0].parts.length === 1 ? word.parts[0].parts[0] : word.parts[0]) : null;
    if (part?.type === 'param' && !part.op && (part.name === '@' || part.name === '*')) return binding['@'] ?? [];
    if (part?.type === 'param' && !part.op && /^[1-9]$/.test(part.name)) return binding[part.name] ? [binding[part.name]] : [];
    return [word];
  });
}

/**
 * What one command does: { kind: 'source' | 'run' | 'call' | 'tool' | 'builtin' | 'dynamic' | 'none', ... }. A run names the
 * script and its arguments. A call names the function and the file that defines it.
 */
export function classify(script, command, all, binding = null) {
  let words = script.test ? specWords(command.words) : command.words;
  let name = staticText(words[0]);
  // A wrapper runs the command after its options: `exec "$CF" "$@"`, `env A=1 zsh x.sh`, `timeout 5 ./run`.
  for (let guard = 0; guard < 4 && name !== null && (Object.hasOwn(wrappers, name) || (script.dialect === 'bats' && name === 'run')); guard++) {
    if (name === 'command' && ['-v', '-V'].includes(staticText(words[1]))) return { kind: 'builtin' };
    if (name === 'env' && words.some((word) => /^-(?:S|-split-string)/.test(staticText(word) ?? ''))) return { kind: 'tool', name };
    const takesValue = new Set(wrappers[name] ?? []);
    let index = 1;
    while (index < words.length) {
      const text = staticText(words[index]);
      if (text === null) break;
      if (text === '--') { index++; break; }
      if (name === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) { index++; continue; }
      if (text === '!' && name === 'run') { index++; continue; }
      if (!/^-/.test(text)) { if (name === 'timeout' && /^[0-9.]+[smhd]?$/.test(text)) index++; break; }
      index += takesValue.has(text) ? 2 : 1;
    }
    words = words.slice(index);
    name = staticText(words[0]);
  }
  if (!words.length) return { kind: 'none' };
  if (name === 'source' || name === '.') return { kind: 'source', word: words[1], words };
  if (script.dialect === 'bats' && name === 'load') return { kind: 'source', word: words[1], words, batsLoad: true };
  if (name !== null && interpreters.has(name)) {
    const kind = shells.has(name) ? 'shell' : name === 'node' ? 'node' : 'other';
    for (let index = 1; index < words.length; index++) {
      const text = staticText(words[index]);
      if (text === '-') return { kind: 'tool', name, stdin: true };
      if (text !== null && /^[-+]/.test(text)) {
        // `sh -c text` runs a command string and `sh -s` reads standard input, also in combined flags such as `-ec`, so the
        // next words are arguments, not a script.
        if ((kind === 'shell' && /^-[A-Za-z]*[cs]/.test(text) && !text.startsWith('--')) || (kind === 'node' && /^(?:--(?:eval|print)(?:=|$)|-[pe])/.test(text)) || (kind === 'other' && ['-c', '-m', '-e'].includes(text))) return { kind: 'tool', name };
        if ((kind === 'shell' && valueOptions.shell.has(text)) || (kind === 'node' && valueOptions.node.has(text))) index++;
        continue;
      }
      if (name === 'deno' && text === 'run') continue;
      return { kind: 'run', word: words[index], args: words.slice(index + 1), interpreter: name };
    }
    return { kind: 'tool', name, stdin: true };
  }
  if (name !== null && /\//.test(name) || name === null) {
    const value = name ?? argumentValue(script, words[0], command, binding);
    if (value === null) return { kind: 'dynamic', text: words[0].text };
    if (/\//.test(value)) return { kind: 'run', word: words[0], args: words.slice(1), interpreter: null };
    name = value.startsWith(root) ? null : value;
    if (name === null) return { kind: 'run', word: words[0], args: words.slice(1), interpreter: null };
  }
  if (script.functions.has(name)) return { kind: 'call', name, target: script.path, args: words.slice(1) };
  if (script.sourced?.has(name)) return { kind: 'call', name, target: script.sourced.get(name), args: words.slice(1) };
  if (builtins.has(name) || name.startsWith('_') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(name)) return { kind: 'builtin' };
  return /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(name) ? { kind: 'tool', name } : { kind: 'none' };
}

/**
 * The command that a ShellSpec line runs: `When run script P` and `When run source P` run P with a shell, `When call f` and
 * `When run command c` run the function or the command, and `Include P` sources P. Other words stay as they are.
 */
export function specWords(words) {
  const word = (text, line) => ({ parts: [{ type: 'literal', value: text }], text, line });
  const head = staticText(words[0]);
  if (head === 'Include') return [word('source', words[0].line), ...words.slice(1)];
  if (head !== 'When' || !['run', 'call'].includes(staticText(words[1]))) return words;
  const kind = staticText(words[2]);
  if (kind === 'script' || kind === 'source') return [word('sh', words[0].line), ...words.slice(3)];
  return words.slice(kind === 'command' ? 3 : 2);
}

/**
 * The "path#name" references of one command: the dispatched functions or the script unit of each script that it runs, the
 * functions of other files that it calls, and the references of the local functions that it calls, with their arguments.
 */
export function referencesOf(script, node, context, { binding = null, follow = false, depth = 0, seen = new Set() } = {}) {
  // A syntax node from a test scan maps to its command record, which knows its function and its position.
  const command = script.records?.get(node) ?? node;
  const action = classify(script, { ...command, words: boundWords(command.words, binding) }, context.all, null);
  const refs = new Set();
  if (action.kind === 'run') {
    const { target } = pathTarget(script, action.word, command, context.all);
    const shell = target ? context.byPath.get(target) : null;
    if (shell) {
      const first = action.args.length ? argumentValue(script, action.args[0], command, null) : '';
      // A run executes the top-level code of the script, and its dispatch selects the functions.
      for (const name of dispatched(shell.facts.dispatch, first)) refs.add(`${target}#${name}`);
      if (shell.hasScriptUnit) refs.add(`${target}#${scriptUnit}`);
      if (!refs.size) refs.add(`${target}#*`);
    } else if (target) refs.add(`${target}#*`);
  } else if (action.kind === 'source') {
    const { target } = pathTarget(script, action.word, command, context.all, { batsLoad: !!action.batsLoad });
    const shell = target ? context.byPath.get(target) : null;
    if (shell?.hasScriptUnit) refs.add(`${target}#${scriptUnit}`);
  } else if (action.kind === 'call') {
    if (action.target !== script.path || !script.test) refs.add(`${action.target}#${action.name}`);
    // A test follows its helper functions into the code that they run, with the arguments of the call. A source function
    // keeps only its direct references, because the callers graph of the test analysis follows the calls.
    const owner = context.byPath.get(action.target), unit = owner?.functions.get(action.name);
    const key = `${action.target}#${action.name}`;
    if (follow && unit && depth < callDepth && !seen.has(key)) {
      const inner = Object.fromEntries([['@', action.args], ...action.args.map((word, index) => [String(index + 1), word])]);
      const next = new Set([...seen, key]);
      for (const nested of owner.unitCommands.get(unit.name) ?? []) for (const reference of referencesOf(owner, nested, context, { binding: inner, follow, depth: depth + 1, seen: next })) refs.add(reference);
    }
  }
  return [...refs];
}
