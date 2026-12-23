// Test cases of one shell test file, from its syntax only: bats `@test` blocks, shunit2 and bashunit `test*` functions,
// ShellSpec `It` blocks, and the calls of ad hoc check helpers, such as `check "name" 'condition'` with a helper that counts
// passes and failures. Static evidence only: the scan runs no test.
import { batsEvidence, boundedPoll } from './bats.mjs';
import { staticText, parseShell } from './parse.mjs';
import { batsRunCheck, caseHelpers, isGuardedFailure } from './test-helpers.mjs';
import { childrenOf, isWord } from './walk.mjs';

const assertionCommand = /^(?:assert|refute)[A-Za-z_]*$|^(?:fail|\[|test|expect|should)$/;
const failureArgument = new Set(['fail', 'failure', 'error', 'nonzero', 'non-zero', 'stop', 'stops', 'refuse', 'refused', 'reject']);
// An expected failure status: "!= 0", "-ne 0", "> 0", or an equality with a literal status other than 0, such as "-eq 2".
const failureCondition = /\b(?:RC|rc|status|code|exit_?code|ret)["'}]?\s*(?:!=|-ne|>|-gt)\s*["']?0\b|\b(?:RC|rc|status|code|exit_?code|ret)["'}]?\s*(?:==?|-eq)\s*["']?[1-9][0-9]*\b|\(\(\s*\$?(?:RC|rc|status|code)\s*\)\)|\$\?\s*(?:!=|-ne)\s*0|\bassert_failure\b|\bassertFalse\b/;
const specGroups = new Set(['Describe', 'Context', 'ExampleGroup', 'fDescribe', 'fContext', 'xDescribe', 'xContext']);
const specCases = new Set(['It', 'Example', 'Specify', 'fIt', 'fExample', 'fSpecify', 'xIt', 'xExample', 'xSpecify']);

/**
 * `references(command, binding)` gives the "path#name" references of one command: the scripts it runs, the functions of
 * sourced files that it calls, and the same for the local functions that it calls. `binding` maps "1", "2" and "@" to the
 * words of a helper call. Returns the test scan: { framework, cases, mocks, focused, fetch }.
 */
export function scanShellTests({ tree, facts, path, dialect, references, sourcedTrees = [] }) {
  const functionNodes = new Map(), helperNodes = new Map();
  collectFunctions(tree.body, functionNodes);
  for (const sourcedTree of sourcedTrees) collectFunctions(sourcedTree.body, helperNodes);
  for (const [name, node] of helperNodes) if (!functionNodes.has(name)) functionNodes.set(name, node);
  const bats = facts.functions.filter((unit) => unit.bats);
  if (bats.length) return result('bats', bats.map((unit) => bodyCase(unit, functionNodes.get(unit.name), references, 'bats', functionNodes)));
  const spec = specCases_(facts, references);
  if (spec) return result('shellspec', spec);
  const helpers = caseHelpers(functionNodes);
  // Commands of an evaluated condition text have no record of their own, so they take the scope of the helper call.
  const records = new Map(facts.commands.map((command) => [command.node, command]));
  const scope = (node) => { const record = records.get(node); return record ? { unit: record.unit, seq: record.seq } : {}; };
  const cases = helpers.size ? helperCases(tree.body, helpers, functionNodes, references, { dialect, scope }) : [];
  const named = facts.functions.filter((unit) => /^test/.test(unit.name) && !unit.parent && !helpers.has(unit.name));
  if (named.length) {
    const framework = facts.commands.some((command) => /(?:^|\/)shunit2$/.test(staticText(command.words[1]) ?? '') || staticText(command.words[0]) === 'shunit2') ? 'shunit2'
      : /[Tt]est\.(?:sh|bash)$/.test(path) && named.some((unit) => unit.name.startsWith('test_')) ? 'bashunit' : 'shell functions';
    cases.push(...named.map((unit) => bodyCase(unit, functionNodes.get(unit.name), references, framework, functionNodes)));
    return result(cases.length > named.length ? 'shell' : framework, cases);
  }
  if (!cases.length) {
    const whole = scriptCase(tree, facts, path, references);
    if (whole) return { ...result('shell script', [whole]), wholeScript: true };
  }
  return result('shell', cases);
}

/**
 * A test script without cases that stops with a failure status when a check fails is one case: `cmd || exit 1` and
 * `if ...; then echo FAIL; exit 1; fi` are its assertions. The case name is the file name without its extension.
 */
function scriptCase(tree, facts, path, references) {
  const exiting = new Set(facts.functions.filter((unit) => unit.exits.some((exit) => exit.kind === 'exit' && !exit.via)).map((unit) => unit.name));
  let guards = 0;
  const refs = new Set(), smells = new Set();
  const visit = (node, conditional) => {
    if (!node || typeof node !== 'object' || node.type === 'function') return;
    if (node.type === 'simple') {
      const name = staticText(node.words[0]), status = staticText(node.words[1]);
      if (conditional && (name === 'exit' && status !== null && /^[0-9]+$/.test(status) && Number(status) !== 0 || exiting.has(name))) guards++;
      if (name === 'sleep') smells.add('fixed-wait');
      for (const reference of references(node, null)) refs.add(reference);
    }
    if (node.type === 'andor') { visit(node.first, conditional); for (const { pipeline } of node.rest) visit(pipeline, true); return; }
    if (node.type === 'if') {
      for (const clause of node.clauses) { visit(clause.condition, conditional); visit(clause.body, true); }
      if (node.elseBody) visit(node.elseBody, true);
      return;
    }
    if (node.type === 'case') { for (const arm of node.arms) visit(arm.body, true); return; }
    for (const child of childrenOf(node)) visit(child, conditional);
  };
  visit(tree.body, false);
  if (!guards) return null;
  const end = Math.max(1, ...facts.commands.map((command) => command.line));
  return { ...emptyCase(path.split('/').pop().replace(/\.[^.]+$/, ''), 1, end), assertions: guards, references: [...refs].sort(), smells: [...smells].sort() };
}

const result = (framework, cases) => ({ framework, mocks: [], focused: cases.filter((item) => item.status === 'focused').map((item) => ({ line: item.line, name: item.name })), fetch: false,
  cases: cases.sort((a, b) => a.line - b.line) });

function collectFunctions(node, map) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'function') for (const name of node.names) if (!map.has(name)) map.set(name, node);
  for (const child of childrenOf(node)) collectFunctions(child, map);
}

const emptyCase = (name, line, end) => ({ name, suite: '', line, end, status: 'active', expectedFailure: false, each: null, assertions: 0, failures: [], references: [], smells: [], plan: false, subtests: 0 });

/** A case whose body is a function: a bats block or a test function. Follows local and sourced helpers up to depth 3. */
function bodyCase(unit, node, references, framework, functionNodes = new Map()) {
  const item = emptyCase(unit.name, unit.line, unit.end);
  const refs = new Set(), visited = new Set([unit.name]);
  // A status check is about the last action before it, for example the last `run`, not about every action of the case.
  let action = [];
  const failed = (line) => item.failures.push({ line, kind: 'exit-status', targets: action.filter((reference) => !reference.endsWith('#*')), expectedTargets: [] });
  const scanBody = (root, depth, inOrBranch = false) => {
    const visit = (current, orBranch, polling = false) => {
      if (!current || typeof current !== 'object' || current.type === 'function') return;
      if (current.type === 'andor') {
        visit(current.first, orBranch, polling);
        for (const link of current.rest) visit(link.pipeline, link.op === '||' || orBranch, polling);
        return;
      }
      if (current.type === 'simple') {
        const name = staticText(current.words[0]);
        if (depth === 0 && (name === 'skip' || name === 'startSkipping')) item.status = 'skipped';
        if (name === 'sleep' && !polling) item.smells.push('fixed-wait');
        const own = depth === 0 ? references(current, null) : [];
        for (const reference of own) refs.add(reference);
        if (own.length) action = own;
        if (framework === 'bats') batsEvidence(item, current, name, depth && name === 'node' ? references(current, null) : own);
        const runCheck = framework === 'bats' && name === 'run' ? batsRunCheck(current.words) : null;
        if (runCheck) { item.assertions++; if (runCheck.failure) failed(current.line); }
        else if (name !== null && assertionCommand.test(name)) {
          item.assertions++;
          const text = current.words.map((word) => word.text).join(' ');
          if (failureCondition.test(text) || /^(?:assert_failure|assertFalse|refute)$/.test(name)) failed(current.line);
        } else if (orBranch && isGuardedFailure(current)) item.assertions++;
        const helper = name && depth < 3 && !visited.has(name) ? functionNodes.get(name) : null;
        if (helper && !helper.bats) { visited.add(name); scanBody(helper.body, depth + 1, false); }
      } else if (current.type === 'test') {
        item.assertions++;
        if (failureCondition.test(current.words.map((word) => word.text).join(' '))) failed(current.line);
      } else if (current.type === 'arith') {
        item.assertions++;
        if (failureCondition.test(current.text)) failed(current.line);
      }
      const bounded = polling || boundedPoll(current);
      for (const child of childrenOf(current)) visit(child, orBranch, bounded);
    };
    visit(root, inOrBranch);
  };
  scanBody(node?.body, 0, false);
  item.references = [...refs].sort();
  item.smells = [...new Set(item.smells)].sort();
  return item;
}

/** Each simple command in a node, outside nested function definitions, and each `[[ ]]` test. */
function walkCommands(node, onCommand, onTest = () => {}) {
  const visit = (current) => {
    if (!current || typeof current !== 'object') return;
    if (current.type === 'function') return;
    if (current.type === 'simple') onCommand(current);
    if (current.type === 'test') onTest(current);
    for (const child of childrenOf(current)) visit(child);
  };
  visit(node);
}

/** ShellSpec: `Describe`/`Context` groups and `It` cases, each closed by `End`, with `The ... should` assertions. */
function specCases_(facts, references) {
  const commands = facts.commands.filter((command) => !command.substitution);
  if (!commands.some((command) => specCases.has(staticText(command.words[0]))) || !commands.some((command) => staticText(command.words[0]) === 'End')) return null;
  const stack = [], cases = [];
  for (const command of commands) {
    const name = staticText(command.words[0]);
    if (specGroups.has(name) || specCases.has(name)) {
      const title = staticText(command.words[1]) ?? command.words[1]?.text ?? '';
      const item = specCases.has(name) ? emptyCase(title, command.line, command.line) : null;
      if (item) {
        item.suite = stack.filter((entry) => !entry.item).map((entry) => entry.title).join(' > ');
        if (name.startsWith('x') || stack.some((entry) => entry.skipped)) item.status = 'skipped';
        if (name.startsWith('f')) item.status = 'focused';
        cases.push(item);
      }
      stack.push({ title, item, skipped: name.startsWith('x'), refs: new Set() });
      continue;
    }
    if (name === 'End') { const entry = stack.pop(); if (entry?.item) { entry.item.end = command.line; entry.item.references = [...entry.refs].sort(); } continue; }
    const open = [...stack].reverse().find((entry) => entry.item);
    if (!open) continue;
    if (name === 'Skip' || name === 'Pending') open.item.status = name === 'Skip' ? 'skipped' : 'todo';
    if (name === 'The' || name === 'Assert') {
      open.item.assertions++;
      const text = command.words.map((word) => word.text).join(' ');
      if (/\bstatus should (?:be failure|not be success|not equal 0)\b|\bshould be failure\b/.test(text)) open.item.failures.push({ line: command.line, kind: 'exit-status', targets: [], expectedTargets: [] });
    }
    // `When run script bin/tool arg` and `When call fn arg` run a command (lib/shell/collect.mjs reads the ShellSpec forms).
    if (name === 'When') for (const reference of references(command, null)) open.refs.add(reference);
  }
  for (const item of cases) for (const failure of item.failures) failure.targets = item.references.filter((reference) => !reference.endsWith('#*'));
  return cases;
}

/**
 * The calls of case helpers, as cases. Each statement of a list is one unit: a check helper call is one case, and a pass
 * report with its failure report in the same statement is one case. The commands since the previous case in the same list
 * are the case's action, so their references are the case's references. A check without its own action reads the result of
 * the action before it.
 */
function helperCases(body, helpers, functionNodes, references, options) {
  const cases = [];
  // `inherited` holds the references of the last action before a nested list, for a check that has no action of its own.
  const visitList = (list, inherited) => {
    let action = [], last = inherited;
    for (const item of list.items) {
      const calls = helperCalls(item, helpers);
      const reporting = calls.filter((call) => call.helper.kind !== 'fail');
      if (!calls.length) { action.push(item); visitNested(item, last); continue; }
      const before = actionReferences(action, helpers, references);
      if (reporting.length > 1 && isCompound(item)) { visitNested(item, before.length ? before : last); action = []; continue; }
      const own = [...action, item];
      let refs = actionReferences(own, helpers, references);
      if (!refs.length) refs = last;
      const units = reporting.length ? reporting : calls.slice(0, 1);
      for (const call of units) cases.push(helperCase(call, refs, own, helpers, references, options));
      last = refs; action = [];
    }
  };
  const visitNested = (node, inherited) => {
    for (const child of childrenOf(node)) {
      if (child?.type === 'list') visitList(child, inherited);
      else if (child?.type === 'function' && helpers.has(child.names[0])) continue;
      else if (child?.type === 'function') visitNested(child, []);
      else if (child && typeof child === 'object' && !isWord(child)) visitNested(child, inherited);
    }
  };
  visitList(body, []);
  return cases;
}

const isCompound = (item) => item.rest.length === 0 && item.first.commands.length === 1 && !['simple', 'function'].includes(item.first.commands[0].type);

/** The helper calls in a statement, outside nested functions, in source order. */
function helperCalls(item, helpers) {
  const calls = [];
  walkCommands(item, (command) => { const helper = helpers.get(staticText(command.words[0])); if (helper) calls.push({ command, helper }); });
  return calls;
}

function actionReferences(items, helpers, references) {
  const refs = new Set();
  for (const item of items) walkCommands(item, (command) => {
    if (helpers.has(staticText(command.words[0]))) return;
    for (const reference of references(command, null)) refs.add(reference);
  });
  return [...refs].sort();
}

function helperCase(call, actionRefs, items, helpers, references, { dialect, scope }) {
  const { command, helper } = call;
  const name = helper.nameArgument === 0 ? command.words.slice(1).map(wordLabel).join(' ') : wordLabel(command.words[helper.nameArgument]);
  const item = emptyCase(name, command.line, command.line);
  // A helper that evaluates its condition checks nothing when the call gives no condition, for example when a missing blank
  // joins the name and the condition into one argument.
  item.assertions = helper.evaluates && !command.words.slice(1).some((word, index) => index + 1 !== helper.nameArgument && word.text !== '') ? 0 : 1;
  const binding = Object.fromEntries([['@', command.words.slice(1)], ...command.words.slice(1).map((word, index) => [String(index + 1), word])]);
  const refs = new Set(actionRefs);
  // The helper itself can run the code under test: `expect pass "name" dir` runs the linter inside `expect`.
  for (const reference of references(command, binding)) refs.add(reference);
  const texts = command.words.slice(1).map((word) => staticText(word) ?? word.text);
  let failure = texts.some((text) => failureArgument.has(text)) || failureCondition.test(texts.join(' '));
  // A check helper that evaluates its argument runs that text as code, so its commands count too.
  if (helper.evaluates) for (const word of command.words.slice(1)) {
    const text = staticText(word);
    if (text === null || word === command.words[helper.nameArgument]) continue;
    const tree = parseShell(text, { dialect });
    walkCommands(tree.body, (inner) => {
      if (staticText(inner.words[0]) === 'sleep') item.smells.push('fixed-wait');
      for (const reference of references({ ...inner, line: command.line, ...scope(command) }, null)) refs.add(reference);
    });
  }
  for (const statement of items) walkCommands(statement, (inner) => { if (staticText(inner.words[0]) === 'sleep') item.smells.push('fixed-wait'); });
  if (!failure) failure = items.some((statement) => failureCondition.test(textOf(statement)));
  item.references = [...refs].sort();
  if (failure) item.failures.push({ line: command.line, kind: 'exit-status', targets: item.references.filter((reference) => !reference.endsWith('#*')), expectedTargets: [] });
  item.smells = [...new Set(item.smells)].sort();
  return item;
}

/** The text of a word as the script shows it, without its outer quotes: "cf run: $out" gives cf run: $out. */
function wordLabel(word) {
  if (!word) return '';
  const fixed = staticText(word);
  if (fixed !== null) return fixed;
  return /^"[^"]*"$/.test(word.text) ? word.text.slice(1, -1) : word.text;
}

/** The source text of the words and tests in a statement, joined, for the failure-condition pattern. */
function textOf(node) {
  const texts = [];
  const visit = (current) => {
    if (!current || typeof current !== 'object') return;
    if (isWord(current)) { texts.push(current.text); return; }
    if (current.type === 'arith') texts.push(`((${current.text}))`);
    for (const child of childrenOf(current)) visit(child);
  };
  visit(node);
  return texts.join(' ');
}
