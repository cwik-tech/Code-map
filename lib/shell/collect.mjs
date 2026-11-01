// Shell scripts in the shared file format: functions as declarations, `source` and script runs as dependency edges, the
// tools that each script runs, and the cases of shell tests with links to the functions that they reach. Read-only: the
// scripts are parsed in this process, and no shell or project command runs.
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { lineCount } from '../git.mjs';
import { isCode } from '../project.mjs';
import { createEvaluator, repositoryCandidates, root } from './evaluate.mjs';
import { scriptUnit, shellFacts } from './facts.mjs';
import { parseShell, shellLimits, staticText } from './parse.mjs';
import { isShellTest, shellCandidate, shellDialect, shellExtension } from './project.mjs';
import { scanShellTests } from './tests.mjs';

export const shellReadLimits = { extensionless: 2000, callDepth: 4 };
export const shellLimitsText = ['Shell facts come from the syntax of each script. Code-map runs no script.',
  'A path counts only when its value is static: a literal, or a path from the script location ($0, BASH_SOURCE, ${0:A:h}). Paths from arguments, the environment or command output are unknown.',
  'A relative path depends on the working folder at run time. Code-map tries the script folder and the repository root.',
  'Test cases of ad hoc check helpers, their action commands and their links to functions are inferred from the order of the statements.'];

const builtins = new Set(['.', ':', '[', 'alias', 'bg', 'bind', 'break', 'builtin', 'caller', 'cd', 'command', 'compgen', 'complete', 'compopt', 'continue', 'declare', 'dirs',
  'disown', 'echo', 'enable', 'eval', 'exec', 'exit', 'export', 'false', 'fc', 'fg', 'getopts', 'hash', 'help', 'history', 'jobs', 'kill', 'let', 'local', 'logout', 'mapfile',
  'popd', 'printf', 'pushd', 'pwd', 'read', 'readarray', 'readonly', 'return', 'set', 'shift', 'shopt', 'source', 'suspend', 'test', 'times', 'trap', 'true', 'type', 'typeset',
  'ulimit', 'umask', 'unalias', 'unset', 'wait', 'print', 'autoload', 'bindkey', 'compdef', 'emulate', 'integer', 'float', 'noglob', 'nocorrect', 'setopt', 'unsetopt', 'whence',
  'where', 'which', 'zmodload', 'zparseopts', 'zstyle', 'functions', 'unfunction', 'disable', 'rehash', 'vared', 'zle', 'zformat', 'sched', 'echoti', 'limit', 'unlimit', 'pushln', 'run']);
const wrappers = new Set(['exec', 'command', 'builtin', 'nohup', 'noglob', 'nocorrect', 'time', 'env', 'nice', 'timeout', 'sudo', 'stdbuf', 'caffeinate', 'taskpolicy']);
const shells = new Set(['sh', 'bash', 'zsh', 'ksh', 'dash', 'bats', 'mksh', 'ash']);
const interpreters = new Set([...shells, 'node', 'python', 'python3', 'bun', 'deno', 'tsx', 'ts-node', 'ruby', 'perl']);
// Options of these programs that take a value, so that the value is not the script.
const valueOptions = { shell: new Set(['-o', '+o', '-O', '+O']), node: new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '--conditions', '-C']),
  wrapper: new Set(['-u', '-g', '-n', '-s', '-k', '-c', '-C', '--signal', '--kill-after', '-o', '-e', '-i']) };

/**
 * `paths` are all snapshot paths, `read(paths)` gives their texts and `stat(paths)` gives { file, link, size }. Returns the shell
 * source files and test files in the shared fact format, the shell roots and the shell report.
 */
export function collectShell(paths, read, stat) {
  const all = new Set(paths), skipped = [];
  const named = paths.filter((path) => shellCandidate(path) && shellExtension.test(path)), namedSet = new Set(named);
  let bare = paths.filter((path) => shellCandidate(path) && !shellExtension.test(path));
  if (bare.length > shellReadLimits.extensionless) {
    skipped.push({ path: null, reason: `${bare.length - shellReadLimits.extensionless} files without an extension were not checked for a shell first line (limit ${shellReadLimits.extensionless}).` });
    bare = bare.slice(0, shellReadLimits.extensionless);
  }
  const sizes = stat(bare);
  bare = bare.filter((path) => sizes.get(path)?.file && !sizes.get(path).link && sizes.get(path).size <= shellLimits.bytes);
  const texts = new Map();
  for (const [path, text] of readEach(read, [...named, ...bare])) texts.set(path, text);
  const scripts = [];
  for (const path of [...named, ...bare].sort()) {
    const text = texts.get(path);
    if (text === undefined) { if (namedSet.has(path)) skipped.push({ path, reason: 'The shell script text is unavailable.' }); continue; }
    if (!shellExtension.test(path) && (text.slice(0, 1024).includes('\u0000') || !shellDialectOf(path, text))) continue;
    const dialect = shellDialect(path, text) ?? 'sh';
    const tree = parseShell(text, { dialect });
    if (tree.limited) skipped.push({ path, reason: tree.errors.at(-1).message });
    scripts.push({ path, text, dialect, tree, facts: shellFacts(tree), test: isShellTest(path) });
  }
  if (!scripts.length) return { files: [], testFacts: [], roots: [], parsedPaths: [], report: skipped.length ? report(scripts, skipped, 0) : null, texts: new Map() };
  const byPath = new Map(scripts.map((script) => [script.path, script]));
  for (const script of scripts) prepare(script);
  for (const script of scripts) script.sourced = sourcedFunctions(script, byPath, all);
  const context = { all, byPath };
  const facts = scripts.map((script) => convert(script, context));
  const sources = facts.filter((file) => !file.testScan), tests = facts.filter((file) => file.testScan);
  // A test script that no other test runs or sources is a test entry; one that only other tests use is a helper.
  const used = new Set(tests.flatMap((file) => file.edges.filter((edge) => edge.target && edge.target !== file.path).map((edge) => edge.target)));
  for (const file of tests) file.testScan.runnable = file.testScan.cases.length > 0 || !used.has(file.path);
  const roots = [...new Set(sources.map((file) => file.path.includes('/') ? file.path.split('/')[0] : '.'))].sort();
  const unresolved = facts.reduce((sum, file) => sum + file.edges.filter((edge) => edge.unresolvedLocal).length, 0);
  return { files: sources, testFacts: tests, roots, parsedPaths: scripts.map((script) => script.path), report: { ...report(scripts, skipped, unresolved), roots },
    texts: new Map(scripts.map((script) => [script.path, script.text])) };
}

function shellDialectOf(path, text) { return shellExtension.test(path) || /^#!/.test(text) && shellDialect(path, text) !== null; }

/** Texts of the paths that Code-map can read. A file that it cannot read is left out, so it does not stop the collection. */
function readEach(read, paths) {
  try { return read(paths); } catch { return new Map(paths.flatMap((path) => { try { return [...read([path])]; } catch { return []; } })); }
}

function report(scripts, skipped, unresolved) {
  const dialects = {};
  for (const script of scripts) dialects[script.dialect] = (dialects[script.dialect] ?? 0) + 1;
  const malformed = scripts.filter((script) => script.tree.errors.length).map((script) => script.path);
  return { state: skipped.length ? 'UNKNOWN' : 'KNOWN', reason: skipped.length ? 'Some shell files exceeded parser limits or could not be read.' : null,
    files: scripts.filter((script) => !script.test).length, tests: scripts.filter((script) => script.test).length, dialects, malformed, unresolvedPaths: unresolved, skipped, limits: shellLimitsText };
}

/** Names, units and the value evaluator of one script. */
function prepare(script) {
  const { facts } = script;
  script.functions = new Map();
  for (const unit of facts.functions) for (const name of [unit.name, ...unit.aliases]) if (!script.functions.has(name)) script.functions.set(name, unit);
  script.unitCommands = new Map();
  for (const command of facts.commands) {
    const key = command.unit ?? scriptUnit;
    if (!script.unitCommands.has(key)) script.unitCommands.set(key, []);
    script.unitCommands.get(key).push(command);
  }
  script.evaluate = createEvaluator({ path: script.path, dialect: script.dialect, assignments: facts.assignments });
  script.hasScriptUnit = facts.script.statements > 0;
}

/** The functions that a script can call from the files that it sources, also through their own `source` commands. */
function sourcedFunctions(script, byPath, all) {
  const functions = new Map(), seen = new Set([script.path]);
  const visit = (current, depth) => {
    for (const command of current.facts.commands) {
      if (!['source', '.'].includes(staticText(command.words[0]))) continue;
      const target = pathTarget(current, command.words[1], command, all);
      const sourced = target.target ? byPath.get(target.target) : null;
      if (!sourced || seen.has(sourced.path)) continue;
      seen.add(sourced.path);
      for (const unit of sourced.facts.functions) for (const name of [unit.name, ...unit.aliases]) if (!functions.has(name)) functions.set(name, sourced.path);
      if (depth < 3) visit(sourced, depth + 1);
    }
  };
  visit(script, 0);
  return functions;
}

/** The repository file that a word names: { target, specifier, value, rooted }. `target` is null when no file matches. */
function pathTarget(script, word, command, all) {
  if (!word) return { target: null, specifier: null, value: null, rooted: false };
  const value = script.evaluate(word, { line: command.line, unit: command.unit });
  const candidates = repositoryCandidates(value, script.path);
  const target = candidates.find((path) => all.has(path)) ?? null;
  const rooted = value !== null && value.startsWith(root);
  return { target, value, rooted, specifier: value === null ? null : rooted ? candidates[0] ?? value.slice(1) : value };
}

/** The value of an argument word, with "$1", "$@" and "$*" taken from the helper call in `binding`. */
function argumentValue(script, word, command, binding) {
  if (!word) return null;
  const part = word.parts.length === 1 ? (word.parts[0].type === 'dquoted' && word.parts[0].parts.length === 1 ? word.parts[0].parts[0] : word.parts[0]) : null;
  if (part?.type === 'param' && binding && !part.op) {
    if (/^[1-9]$/.test(part.name)) return binding[part.name] ? argumentValue(script, binding[part.name], command, null) : null;
    if (part.name === '@' || part.name === '*') return binding['@']?.[0] ? argumentValue(script, binding['@'][0], command, null) : null;
  }
  return staticText(word) ?? script.evaluate(word, { line: command.line, unit: command.unit });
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
function classify(script, command, all, binding = null) {
  let words = script.test ? specWords(command.words) : command.words;
  let name = staticText(words[0]);
  // A wrapper runs the command after its options: `exec "$CF" "$@"`, `env A=1 zsh x.sh`, `timeout 5 ./run`.
  for (let guard = 0; guard < 4 && name !== null && (wrappers.has(name) || (script.dialect === 'bats' && name === 'run')); guard++) {
    if (name === 'command' && ['-v', '-V'].includes(staticText(words[1]))) return { kind: 'builtin' };
    let index = 1;
    while (index < words.length) {
      const text = staticText(words[index]);
      if (text === null) break;
      if (text === '--') { index++; break; }
      if (name === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) { index++; continue; }
      if (name === 'timeout' && /^[0-9.]+[smhd]?$/.test(text)) { index++; break; }
      if (text === '!' && name === 'run') { index++; continue; }
      if (!/^-/.test(text)) break;
      index += valueOptions.wrapper.has(text) && name !== 'env' ? 2 : 1;
    }
    words = words.slice(index);
    name = staticText(words[0]);
  }
  if (!words.length) return { kind: 'none' };
  if (name === 'source' || name === '.') return { kind: 'source', word: words[1], words };
  if (name !== null && interpreters.has(name)) {
    const kind = shells.has(name) ? 'shell' : name === 'node' ? 'node' : 'other';
    for (let index = 1; index < words.length; index++) {
      const text = staticText(words[index]);
      if (text !== null && /^[-+]/.test(text)) {
        if ((kind === 'shell' && text === '-c') || (kind === 'node' && ['-e', '--eval', '-p', '--print'].includes(text)) || (kind === 'other' && ['-c', '-m', '-e'].includes(text))) return { kind: 'tool', name };
        if ((kind === 'shell' && valueOptions.shell.has(text)) || (kind === 'node' && valueOptions.node.has(text))) index++;
        continue;
      }
      if (name === 'deno' && text === 'run') continue;
      return { kind: 'run', word: words[index], args: words.slice(index + 1), interpreter: name };
    }
    return { kind: 'tool', name };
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
function specWords(words) {
  const word = (text, line) => ({ parts: [{ type: 'literal', value: text }], text, line });
  const head = staticText(words[0]);
  if (head === 'Include') return [word('source', words[0].line), ...words.slice(1)];
  if (head !== 'When' || !['run', 'call'].includes(staticText(words[1]))) return words;
  const kind = staticText(words[2]);
  if (kind === 'script' || kind === 'source') return [word('sh', words[0].line), ...words.slice(3)];
  return words.slice(kind === 'command' ? 3 : 2);
}

/** The functions of a shell script that a run with this first argument reaches, from its subcommand dispatch. */
function dispatched(target, first) {
  const dispatch = target.facts.dispatch;
  if (!dispatch) return [];
  // An unknown first argument (null) can select any arm, so it names no function.
  if (first === null) return [];
  const arm = dispatch.arms.find((item) => item.words.includes(first)) ?? dispatch.arms.find((item) => item.patterns.some((pattern) => globMatch(pattern, first)));
  return arm ? arm.functions : dispatch.fallback;
}

const globMatch = (pattern, value) => new RegExp(`^${pattern.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`).test(value);

/**
 * The "path#name" references of one command: the dispatched functions or the script unit of each script that it runs, the
 * functions of other files that it calls, and the references of the local functions that it calls, with their arguments.
 */
function referencesOf(script, command, context, { binding = null, follow = false, depth = 0, seen = new Set() } = {}) {
  const action = classify(script, { ...command, words: boundWords(command.words, binding) }, context.all, null);
  const refs = new Set();
  if (action.kind === 'run') {
    const { target } = pathTarget(script, action.word, command, context.all);
    const shell = target ? context.byPath.get(target) : null;
    if (shell) {
      const first = action.args.length ? argumentValue(script, action.args[0], command, null) : '';
      // A run executes the top-level code of the script, and its dispatch selects the functions.
      for (const name of dispatched(shell, first)) refs.add(`${target}#${name}`);
      if (shell.hasScriptUnit) refs.add(`${target}#${scriptUnit}`);
      if (!refs.size) refs.add(`${target}#*`);
    } else if (target) refs.add(`${target}#*`);
  } else if (action.kind === 'source') {
    const { target } = pathTarget(script, action.word, command, context.all);
    const shell = target ? context.byPath.get(target) : null;
    if (shell?.hasScriptUnit) refs.add(`${target}#${scriptUnit}`);
  } else if (action.kind === 'call') {
    if (action.target !== script.path || !script.test) refs.add(`${action.target}#${action.name}`);
    // A test follows its helper functions into the code that they run, with the arguments of the call. A source function
    // keeps only its direct references, because the callers graph of the test analysis follows the calls.
    const owner = context.byPath.get(action.target), unit = owner?.functions.get(action.name);
    const key = `${action.target}#${action.name}`;
    if (follow && unit && depth < shellReadLimits.callDepth && !seen.has(key)) {
      const inner = Object.fromEntries([['@', action.args], ...action.args.map((word, index) => [String(index + 1), word])]);
      const next = new Set([...seen, key]);
      for (const nested of owner.unitCommands.get(unit.name) ?? []) for (const reference of referencesOf(owner, nested, context, { binding: inner, follow, depth: depth + 1, seen: next })) refs.add(reference);
    }
  }
  return [...refs];
}

/** One script in the shared file format, with edges, declarations, shell facts and, for a test, its scan. */
function convert(script, context) {
  const { path, text, facts, dialect } = script, all = context.all;
  const edges = [], tools = new Set(), runs = new Map();
  const references = (command, binding) => referencesOf(script, command, context, { binding, follow: true });
  const edge = (fields) => { if (fields.target === path) return; if (!edges.some((item) => item.target === fields.target && item.specifier === fields.specifier && item.mode === fields.mode && item.line === fields.line)) edges.push(fields); };
  for (const command of facts.commands) {
    const action = classify(script, command, all);
    if (action.kind === 'tool') tools.add(action.name);
    if (action.kind === 'run' && action.interpreter) tools.add(action.interpreter);
    if (action.kind !== 'source' && action.kind !== 'run') continue;
    const found = pathTarget(script, action.word, command, all);
    if (!found.target && found.value === null && action.kind === 'run' && action.interpreter === null) continue; // a command from a variable, such as "$EDITOR"
    if (!found.target && found.value !== null && !found.rooted && action.kind === 'run' && action.interpreter === null && !/^\.{0,2}\//.test(found.value)) continue;
    const shell = found.target ? context.byPath.get(found.target) : null;
    const names = new Set();
    if (shell && action.kind === 'run') {
      const first = action.args.length ? argumentValue(script, action.args[0], command, null) : '';
      for (const name of dispatched(shell, first)) names.add(name);
    }
    if (shell && action.kind === 'source') for (const [name, from] of script.sourced) if (from === found.target && facts.commands.some((item) => staticText(item.words[0]) === name)) names.add(name);
    const fields = { target: found.target, specifier: found.specifier, kind: !found.target || shell ? 'value' : 'side-effect', mode: action.kind === 'source' ? 'source' : 'exec', line: command.line,
      typeNames: [], valueNames: !found.target || shell ? (names.size ? [...names].sort() : ['*']) : [],
      unresolvedLocal: !found.target && found.rooted && repositoryCandidates(found.value, path).length > 0,
      shell: { command: action.kind === 'source' ? 'source' : action.interpreter ?? 'run', text: action.word.text, ...(found.value === null ? { dynamic: true } : {}), ...(found.rooted ? {} : found.value !== null ? { base: 'working-folder' } : {}) } };
    if (found.target) runs.set(found.target, (runs.get(found.target) ?? 0) + 1);
    edge(fields);
  }
  // The other scripts that a test names in a variable, such as a fake tool: CF_ORCA="$here/fake-orca".
  for (const item of facts.assignments) {
    if (!item.value) continue;
    const found = pathTarget(script, item.value, { line: item.line, unit: item.unit }, all);
    if (!found.target || runs.has(found.target) || !context.byPath.has(found.target) || edges.some((each) => each.target === found.target)) continue;
    edge({ target: found.target, specifier: found.specifier, kind: 'side-effect', mode: 'path', line: item.line, typeNames: [], valueNames: [], shell: { command: 'path', text: item.value.text } });
  }
  const declarations = declarationsOf(script, context);
  const testScan = script.test ? scanShellTests({ tree: script.tree, facts, path, dialect, references }) : null;
  // The names that this file reaches in each script: the dispatched functions of a run and the called functions of a source.
  const reached = new Map();
  const note = (reference) => { const cut = reference.lastIndexOf('#'), target = reference.slice(0, cut), name = reference.slice(cut + 1); if (target !== path && name !== '*') reached.set(target, new Set([...(reached.get(target) ?? []), name])); };
  const walk = (list) => { for (const item of list) { item.metrics.references.forEach(note); walk(item.children); } };
  walk(declarations);
  for (const item of testScan?.cases ?? []) item.references.forEach(note);
  for (const item of edges) if (item.target && item.kind === 'value' && reached.has(item.target)) item.valueNames = [...new Set([...item.valueNames.filter((name) => name !== '*'), ...reached.get(item.target)])].sort();
  const valueEdges = edges.filter((item) => item.target && item.kind === 'value');
  const imports = [...new Set(edges.map((item) => item.target).filter(Boolean))].sort();
  const uses = {}, valueUses = {};
  for (const item of valueEdges) uses[item.target] = valueUses[item.target] = [...new Set([...(uses[item.target] ?? []), ...item.valueNames])].sort();
  const file = { path, language: 'shell', contentDigest: createHash('sha256').update(text).digest('hex'), lines: lineCount(text), header: headerOf(text),
    imports, externals: [], exports: [], exportDetails: [], reexports: [], edges: edges.sort((a, b) => a.line - b.line), uses, valueUses, declarations, patterns: [],
    syntax: { errors: script.tree.errors.length, diagnostics: script.tree.errors },
    shell: { dialect, options: facts.options, tools: [...tools].sort(), functions: facts.functions.length, heredocs: script.tree.heredocs,
      subcommands: facts.dispatch ? facts.dispatch.arms.flatMap((arm) => arm.words.map((word) => ({ word, functions: arm.functions, line: arm.line }))) : [] } };
  if (testScan) file.testScan = testScan;
  return file;
}

/** Functions as declarations, nested functions as children, and the top-level code as the "(script)" unit when it has statements. */
function declarationsOf(script, context) {
  const { facts } = script;
  const own = (unit) => (script.unitCommands.get(unit.name) ?? []);
  const declaration = (unit, kind) => {
    const references = new Set();
    for (const command of own(unit)) for (const reference of referencesOf(script, command, context)) if (reference !== `${script.path}#${unit.name}`) references.add(reference);
    return { name: unit.name, kind, start: unit.line, end: unit.end, exported: false, planned: false, comment: '', children: [],
      metrics: { lines: unit.end - unit.line + 1, internalDependencies: [], hookCalls: [], failureExits: unit.exits.map(({ line, kind: exit, via }) => ({ line, kind: exit, ...(via ? { via } : {}) })),
        references: [...references].sort(), complexity: { start: unit.line, end: unit.end, cyclomatic: unit.cyclomatic, nesting: unit.nesting, cognitive: unit.cognitive } } };
  };
  const byName = new Map(), top = [];
  for (const unit of facts.functions) {
    const item = declaration(unit, unit.bats ? 'test' : 'function');
    byName.set(unit.name, item);
    const parent = unit.parent ? byName.get(unit.parent) : null;
    (parent ? parent.children : top).push(item);
  }
  if (script.hasScriptUnit && !script.test) top.unshift(declaration({ ...facts.script, name: scriptUnit }, 'script'));
  return top;
}

/** The comment block after the first line, as the file header. */
function headerOf(text) {
  const lines = text.split(/\r?\n/), header = [];
  for (const line of lines.slice(/^#!/.test(lines[0] ?? '') ? 1 : 0)) {
    if (!/^\s*#/.test(line)) break;
    header.push(line.replace(/^\s*#+ ?/, ''));
  }
  return header.join('\n').trim().slice(0, 2000);
}

/** The started paths of the code that shell scripts run, such as `node bin/tool.mjs`, for the export usage of that code. */
export function shellStarts(files, known) {
  const entries = [];
  for (const file of files) for (const item of file.edges ?? []) {
    if (item.mode !== 'exec' || !item.target || !known.has(item.target) || !(isCode(item.target) || item.target.endsWith('.py'))) continue;
    if (!entries.some((entry) => entry.path === item.target && entry.via === file.path)) entries.push({ path: item.target, via: file.path, reason: 'path-start:shell' });
  }
  return entries;
}
