// Shell scripts in the shared file format: functions as declarations, `source` and script runs as dependency edges, the
// tools that each script runs, and the cases of shell tests with links to the functions that they reach. Read-only: the
// scripts are parsed in this process, and no shell or project command runs.
import { createHash } from 'node:crypto';
import { lineCount } from '../git.mjs';
import { isCode, isScaffoldTemplate } from '../project.mjs';
import { argumentValue, classify, pathTarget, referencesOf, specWords } from './commands.mjs';
import { dispatched } from './dispatch.mjs';
import { createEvaluator, repositoryCandidates } from './evaluate.mjs';
import { scriptUnit, shellFacts } from './facts.mjs';
import { parseShell, shellLimits, staticText } from './parse.mjs';
import { isShellTest, shellCandidate, shellDialect, shellExtension } from './project.mjs';
import { scanShellTests } from './tests.mjs';

const shellReadLimits = { extensionless: 2000 };
const helperTestFile = /(?:^|\/)(?:lib|helpers?|common|fixtures?|test[_-]helper|(?:[\w-]+[_-])?(?:lib|helpers?|fixtures?))\.(?:sh|bash|zsh)$/;
const shellLimitsText = ['Shell facts come from the syntax of each script. Code-map runs no script.',
  'A path counts only when its value is static: a literal, or a path from the script location ($0, BASH_SOURCE, ${0:A:h}). Paths from arguments, the environment or command output are unknown.',
  'A relative path depends on the working folder at run time. Code-map tries the script folder and the repository root.',
  'Test cases of ad hoc check helpers, their action commands and their links to functions are inferred from the order of the statements.'];

/**
 * `paths` are all snapshot paths, `read(paths)` gives their texts and `stat(paths)` gives { file, link, size }. Returns the shell
 * source files and test files in the shared fact format, the shell roots and the shell report.
 */
export function collectShell(paths, read, stat, config = null) {
  const all = new Set(paths), skipped = [];
  const named = paths.filter((path) => shellCandidate(path) && !isScaffoldTemplate(path, config) && shellExtension.test(path)), namedSet = new Set(named);
  let bare = paths.filter((path) => shellCandidate(path) && !isScaffoldTemplate(path, config) && !shellExtension.test(path));
  if (bare.length > shellReadLimits.extensionless) {
    skipped.push({ path: null, reason: `${bare.length - shellReadLimits.extensionless} files without an extension were not checked for a shell first line (limit ${shellReadLimits.extensionless}).` });
    bare = bare.slice(0, shellReadLimits.extensionless);
  }
  // Code-map reads no symbolic link: in the working tree a link can lead to any file of the computer. Git lists no file below
  // a linked folder, so the leaf check covers the folders too. Large files are skipped before they are read.
  const sizes = stat([...named, ...bare]);
  const readable = (path) => sizes.get(path)?.file && !sizes.get(path).link && sizes.get(path).size <= shellLimits.bytes;
  for (const path of named.filter((path) => !readable(path))) skipped.push({ path, reason: sizes.get(path)?.link ? 'The shell script is a symbolic link, and Code-map does not follow it.'
    : sizes.get(path)?.file ? `The shell script exceeds the ${shellLimits.bytes} byte parser limit.` : 'The shell script is not a regular file.' });
  const candidates = [...named, ...bare].filter(readable);
  const texts = new Map();
  for (const [path, text] of readEach(read, candidates)) texts.set(path, text);
  const scripts = [];
  for (const path of candidates.sort()) {
    const text = texts.get(path);
    if (text === undefined) { if (namedSet.has(path)) skipped.push({ path, reason: 'The shell script text is unavailable.' }); continue; }
    if (!shellExtension.test(path) && (text.slice(0, 1024).includes('\u0000') || !shellDialectOf(path, text))) continue;
    const dialect = shellDialect(path, text) ?? 'sh';
    const tree = parseShell(text, { dialect });
    if (tree.limited) skipped.push({ path, reason: tree.errors.at(-1).message });
    scripts.push({ path, text, dialect, tree, facts: shellFacts(tree), test: isShellTest(path) });
  }
  if (!scripts.length) return { files: [], testFacts: [], roots: [], parsedPaths: [], malformedTests: [], report: skipped.length ? report(scripts, skipped, 0) : null, texts: new Map() };
  const byPath = new Map(scripts.map((script) => [script.path, script]));
  for (const script of scripts) prepare(script);
  for (const script of scripts) { const loaded = sourcedFunctions(script, byPath, all); script.sourced = loaded.functions; script.sourcedPaths = loaded.paths; }
  const context = { all, byPath };
  const facts = scripts.map((script) => convert(script, context));
  const sources = facts.filter((file) => !file.testScan), tests = facts.filter((file) => file.testScan);
  // A test script that no other test runs or sources is a test entry; one that only other tests use is a helper.
  const used = new Set(tests.flatMap((file) => file.edges.filter((edge) => edge.target && edge.target !== file.path).map((edge) => edge.target)));
  for (const file of tests) {
    // A sourced or started helper is no test of its own, also when its guards look like the checks of a one-scenario test.
    if (file.testScan.wholeScript && used.has(file.path)) Object.assign(file.testScan, { framework: 'shell', cases: [], focused: [] });
    delete file.testScan.wholeScript;
    file.testScan.runnable = file.testScan.cases.length > 0 || (!used.has(file.path) && !helperTestFile.test(file.path));
  }
  // The top-level folder of each shell source, or the path of a top-level script: "." would be the whole repository.
  const roots = [...new Set(sources.map((file) => file.path.includes('/') ? file.path.split('/')[0] : file.path))].sort();
  const unresolved = facts.reduce((sum, file) => sum + file.edges.filter((edge) => edge.unresolvedLocal).length, 0);
  // A test script with syntax errors can have more cases than the scan found, so it stays unreadable for removal evidence.
  const malformedTests = scripts.filter((script) => script.test && script.tree.errors.length).map((script) => script.path);
  return { files: sources, testFacts: tests, roots, parsedPaths: scripts.map((script) => script.path), malformedTests, report: { ...report(scripts, skipped, unresolved), roots },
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
  script.records = new Map(facts.commands.map((command) => [command.node, command]));
  for (const command of facts.commands) {
    const key = command.unit ?? scriptUnit;
    if (!script.unitCommands.has(key)) script.unitCommands.set(key, []);
    script.unitCommands.get(key).push(command);
  }
  script.evaluate = createEvaluator({ path: script.path, dialect: script.dialect, assignments: facts.assignments });
  script.hasScriptUnit = facts.script.statements > 0;
}

/** The functions that a script can call from the files that it sources or Bats-loads, also through their own sources. */
function sourcedFunctions(script, byPath, all) {
  const functions = new Map(), paths = [], seen = new Set([script.path]);
  const visit = (current, depth) => {
    for (const command of current.facts.commands) {
      const words = current.test ? specWords(command.words) : command.words; // ShellSpec `Include lib.sh` sources lib.sh
      const head = staticText(words[0]), batsLoad = current.dialect === 'bats' && head === 'load';
      if (!batsLoad && !['source', '.'].includes(head)) continue;
      const target = pathTarget(current, words[1], command, all, { batsLoad });
      const sourced = target.target ? byPath.get(target.target) : null;
      if (!sourced || seen.has(sourced.path)) continue;
      seen.add(sourced.path);
      paths.push(sourced.path);
      for (const unit of sourced.facts.functions) for (const name of [unit.name, ...unit.aliases]) if (!functions.has(name)) functions.set(name, sourced.path);
      if (depth < 3) visit(sourced, depth + 1);
    }
  };
  visit(script, 0);
  return { functions, paths };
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
    const found = pathTarget(script, action.word, command, all, { batsLoad: !!action.batsLoad });
    if (!found.target && found.value === null && action.kind === 'run' && action.interpreter === null) continue; // a command from a variable, such as "$EDITOR"
    // A path outside the repository, such as /usr/bin/env, ~/.toolrc or "$here/../../x", is a system dependency, not an edge.
    if (!found.target && found.value !== null && repositoryCandidates(found.value, path).length === 0) continue;
    if (!found.target && found.value !== null && !found.rooted && action.kind === 'run' && action.interpreter === null && !/^\.\.?\//.test(found.value)) continue;
    const shell = found.target ? context.byPath.get(found.target) : null;
    const names = new Set();
    if (shell && action.kind === 'run') {
      const first = action.args.length ? argumentValue(script, action.args[0], command, null) : '';
      for (const name of dispatched(shell.facts.dispatch, first)) names.add(name);
    }
    if (shell && action.kind === 'source') for (const [name, from] of script.sourced) if (from === found.target && facts.commands.some((item) => staticText(item.words[0]) === name)) names.add(name);
    const fields = { target: found.target, specifier: found.specifier, kind: !found.target || shell ? 'value' : 'side-effect', mode: action.kind === 'source' ? 'source' : 'exec', line: command.line,
      typeNames: [], valueNames: !found.target || shell ? (names.size ? [...names].sort() : ['*']) : [],
      unresolvedLocal: !found.target && found.rooted,
      shell: { command: action.kind === 'source' ? 'source' : action.interpreter ?? 'run', text: action.word.text, ...(found.value === null ? { dynamic: true } : {}), ...(found.rooted ? {} : found.value !== null ? { base: 'working-folder' } : {}) } };
    if (found.target) runs.set(found.target, (runs.get(found.target) ?? 0) + 1);
    edge(fields);
  }
  // The other scripts that a test names in a variable, such as a fake tool: CF_ORCA="$here/fake-orca".
  for (const item of facts.assignments) {
    if (!item.value) continue;
    const found = pathTarget(script, item.value, { seq: item.seq, unit: item.unit }, all);
    if (!found.target || runs.has(found.target) || !context.byPath.has(found.target) || edges.some((each) => each.target === found.target)) continue;
    edge({ target: found.target, specifier: found.specifier, kind: 'side-effect', mode: 'path', line: item.line, typeNames: [], valueNames: [], shell: { command: 'path', text: item.value.text } });
  }
  const declarations = declarationsOf(script, context);
  const sourcedTrees = (script.sourcedPaths ?? []).map((target) => context.byPath.get(target)?.tree).filter(Boolean);
  const testScan = script.test ? scanShellTests({ tree: script.tree, facts, path, dialect, references, sourcedTrees }) : null;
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

/**
 * The shell sources of the commit that the working tree deleted, so that the change list keeps them. `paths` are the paths
 * of the commit, `present` the paths of the working tree, and `read` reads the commit. The first line decides a file without
 * an extension.
 */
export function deletedShellSources(paths, present, read) {
  const gone = paths.filter((path) => !present.has(path) && shellCandidate(path) && !isShellTest(path)).slice(0, shellReadLimits.extensionless);
  if (!gone.length) return [];
  const texts = readEach(read, gone);
  return gone.filter((path) => shellExtension.test(path) || (texts.has(path) && shellDialectOf(path, texts.get(path))));
}

/** A path that a shell test can have, also in an older commit: a shell test name, or a shell candidate in a test folder. */
export const shellTestPath = (path) => shellCandidate(path) && isShellTest(path);

/** The started paths of the code that shell scripts run, such as `node bin/tool.mjs`, for the export usage of that code. */
export function shellStarts(files, known) {
  const entries = [];
  for (const file of files) for (const item of file.edges ?? []) {
    if (item.mode !== 'exec' || !item.target || !known.has(item.target) || !(isCode(item.target) || item.target.endsWith('.py'))) continue;
    if (!entries.some((entry) => entry.path === item.target && entry.via === file.path)) entries.push({ path: item.target, via: file.path, reason: 'path-start:shell' });
  }
  return entries;
}
