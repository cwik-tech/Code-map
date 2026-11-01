// Test cases of one shell test file, from its syntax only: bats `@test` blocks, shunit2 and bashunit `test*` functions,
// ShellSpec `It` blocks, and the calls of ad hoc check helpers, such as `check "name" 'condition'` with a helper that counts
// passes and failures. Static evidence only: the scan runs no test.
import { staticText, parseShell } from './parse.mjs';
import { childrenOf, isWord } from './walk.mjs';

const passText = /^\s*(?:ok|pass(?:ed)?|success|✓|✔|\[ok\]|\[pass\])(?![A-Za-z])/i;
const failText = /^\s*(?:not ok|fail(?:ed|ure)?|error|✗|✘|\[fail\])(?![A-Za-z])/i;
const passCounter = /^(?:pass(?:ed|es)?|oks?|successes|succeeded|n_?pass|pass(?:ed)?_?count)$/i;
const failCounter = /^(?:fail(?:ed|s|ures?)?|errors?|bad|n_?fail|fail(?:ed)?_?count)$/i;
const assertionCommand = /^(?:assert|refute)[A-Za-z_]*$|^(?:fail|\[|test|expect|should)$/;
const failureArgument = new Set(['fail', 'failure', 'error', 'nonzero', 'non-zero', 'stop', 'stops', 'refuse', 'refused', 'reject']);
const failureCondition = /\b(?:RC|rc|status|code|exit_?code|ret)["'}]?\s*(?:!=|-ne|>|-gt)\s*["']?0\b|\(\(\s*\$?(?:RC|rc|status|code)\s*\)\)|\$\?\s*(?:!=|-ne)\s*0|\bassert_failure\b|\bassertFalse\b/;
const specGroups = new Set(['Describe', 'Context', 'ExampleGroup', 'fDescribe', 'fContext', 'xDescribe', 'xContext']);
const specCases = new Set(['It', 'Example', 'Specify', 'fIt', 'fExample', 'fSpecify', 'xIt', 'xExample', 'xSpecify']);

/**
 * `references(command, binding)` gives the "path#name" references of one command: the scripts it runs, the functions of
 * sourced files that it calls, and the same for the local functions that it calls. `binding` maps "1", "2" and "@" to the
 * words of a helper call. Returns the test scan: { framework, cases, mocks, focused, fetch }.
 */
export function scanShellTests({ tree, facts, path, dialect, references }) {
  const functionNodes = new Map();
  collectFunctions(tree.body, functionNodes);
  const bats = facts.functions.filter((unit) => unit.bats);
  if (bats.length) return result('bats', bats.map((unit) => bodyCase(unit, functionNodes.get(unit.name), references, 'bats')));
  const spec = specCases_(facts, references);
  if (spec) return result('shellspec', spec);
  const helpers = caseHelpers(functionNodes);
  const cases = helpers.size ? helperCases(tree.body, helpers, functionNodes, references, dialect) : [];
  const named = facts.functions.filter((unit) => /^test/.test(unit.name) && !unit.parent && !helpers.has(unit.name));
  if (named.length) {
    const framework = facts.commands.some((command) => /(?:^|\/)shunit2$/.test(staticText(command.words[1]) ?? '') || staticText(command.words[0]) === 'shunit2') ? 'shunit2'
      : /[Tt]est\.(?:sh|bash)$/.test(path) && named.some((unit) => unit.name.startsWith('test_')) ? 'bashunit' : 'shell functions';
    cases.push(...named.map((unit) => bodyCase(unit, functionNodes.get(unit.name), references, framework)));
    return result(cases.length > named.length ? 'shell' : framework, cases);
  }
  return result('shell', cases);
}

const result = (framework, cases) => ({ framework, mocks: [], focused: cases.filter((item) => item.status === 'focused').map((item) => ({ line: item.line, name: item.name })), fetch: false,
  cases: cases.sort((a, b) => a.line - b.line) });

function collectFunctions(node, map) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'function') for (const name of node.names) if (!map.has(name)) map.set(name, node);
  for (const child of childrenOf(node)) collectFunctions(child, map);
}

const emptyCase = (name, line, end) => ({ name, suite: '', line, end, status: 'active', expectedFailure: false, each: null, assertions: 0, failures: [], references: [], smells: [], plan: false, subtests: 0 });

/** A case whose body is a function: a bats block or a test function. */
function bodyCase(unit, node, references, framework) {
  const item = emptyCase(unit.name, unit.line, unit.end);
  const refs = new Set();
  walkCommands(node?.body, (command) => {
    const name = staticText(command.words[0]);
    if (name === 'skip' || name === 'startSkipping') item.status = 'skipped';
    if (name === 'sleep') item.smells.push('fixed-wait');
    if (name !== null && (assertionCommand.test(name) || (framework === 'bats' && name === 'run' && staticText(command.words[1]) === '!'))) {
      item.assertions++;
      const text = command.words.map((word) => word.text).join(' ');
      if (failureCondition.test(text) || /^(?:assert_failure|assertFalse|refute)$/.test(name) || (name === 'run' && staticText(command.words[1]) === '!')) item.failures.push({ line: command.line, kind: 'exit-status', targets: [], expectedTargets: [] });
    }
    for (const reference of references(command, null)) refs.add(reference);
  }, (test) => {
    item.assertions++;
    if (failureCondition.test(test.words.map((word) => word.text).join(' '))) item.failures.push({ line: test.line, kind: 'exit-status', targets: [], expectedTargets: [] });
  });
  item.references = [...refs].sort();
  for (const failure of item.failures) failure.targets = item.references.filter((reference) => !reference.endsWith('#*'));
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
 * Local functions that report a test result, by name: { kind, nameArgument, evaluates }. `kind` is "check" (the function
 * reports a pass and a failure), "pass" or "fail". `nameArgument` is the position of the case name (0 for all arguments).
 * A function that calls a reporter with one of its own arguments becomes a check helper too.
 */
function caseHelpers(functionNodes) {
  const helpers = new Map();
  for (const [name, node] of functionNodes) {
    const sides = new Set(), messages = [];
    let evaluates = false;
    walkTree(node.body, (current) => {
      if (current.type === 'simple') {
        const command = staticText(current.words[0]);
        if (command === 'eval') evaluates = true;
        for (const item of current.assignments) counterSide(item.name, item.value, sides);
        if (command === 'let') for (const word of current.words.slice(1)) incrementSide(staticText(word) ?? '', sides);
        if (['print', 'echo', 'printf'].includes(command)) for (const word of current.words.slice(1)) {
          const text = visibleText(word);
          if (passText.test(text)) { sides.add('pass'); messages.push(current); }
          else if (failText.test(text)) { sides.add('fail'); messages.push(current); }
        }
      }
      if (current.type === 'arith') incrementSide(current.text, sides);
      for (const part of current.parts ?? []) if (part.type === 'arith') incrementSide(part.text, sides);
    });
    if (!sides.size) continue;
    helpers.set(name, { kind: sides.size === 2 ? 'check' : [...sides][0], nameArgument: nameArgument(node, messages), evaluates });
  }
  // One level of wrappers: `assert_eq() { [[ $1 == $2 ]] && pass "$3" || fail "$3"; }`. A wrapper reports one result, outside
  // a loop, and its message names one of its own arguments. A function that reports several results holds several cases.
  for (const [name, node] of functionNodes) {
    if (helpers.has(name)) continue;
    const kinds = new Set();
    let position = null, reports = 0, looped = false;
    const visit = (current, inLoop) => {
      if (!current || typeof current !== 'object' || current.type === 'function') return;
      if (current.type === 'simple') {
        const helper = helpers.get(staticText(current.words[0]));
        if (helper) {
          kinds.add(helper.kind);
          if (helper.kind !== 'fail') { reports++; looped ||= inLoop; }
          position ??= positional(current.words[helper.nameArgument || 1], node);
        }
      }
      for (const child of childrenOf(current)) visit(child, inLoop || current.type === 'loop' || current.type === 'for');
    };
    visit(node.body, false);
    if (((kinds.has('pass') && kinds.has('fail')) || kinds.has('check')) && reports === 1 && !looped && position !== null) helpers.set(name, { kind: 'check', nameArgument: position, evaluates: false, wrapper: true });
  }
  return helpers;
}

/** Each node of a tree outside nested functions, words included. */
function walkTree(node, fn) {
  const visit = (current) => {
    if (!current || typeof current !== 'object') return;
    if (current.type === 'function') return;
    fn(current);
    for (const child of childrenOf(current)) visit(child);
  };
  visit(node);
}

/** The text of a word with its expansions left out: "${GREEN}PASS${RESET} $1" gives "PASS ". */
function visibleText(word) {
  const text = (parts) => parts.map((part) => part.type === 'literal' || part.type === 'quoted' ? part.value : part.type === 'dquoted' ? text(part.parts) : '').join('');
  return text(word.parts);
}

function counterSide(name, value, sides) {
  const arith = value?.parts?.length === 1 ? value.parts[0] : null;
  if (arith?.type === 'arith' && new RegExp(`^\\s*\\$?${name}\\s*\\+\\s*1\\s*$`).test(arith.text)) addSide(name, sides);
}

function incrementSide(text, sides) {
  const match = /^\s*(?:\+\+\s*([A-Za-z_]\w*)|([A-Za-z_]\w*)\s*(?:\+\+|\+=\s*1))\s*$/.exec(text);
  if (match) addSide(match[1] ?? match[2], sides);
}

function addSide(name, sides) {
  if (passCounter.test(name)) sides.add('pass');
  else if (failCounter.test(name)) sides.add('fail');
}

/** The argument position that the result message prints: `$2`, or a local such as `name=$2`. "$*" and "$@" give 0. */
function nameArgument(node, messages) {
  for (const message of messages) for (const word of message.words.slice(1)) {
    const found = positional(word, node);
    if (found !== null) return found;
  }
  return 1;
}

function positional(word, node) {
  if (!word) return null;
  const locals = new Map();
  walkTree(node.body, (current) => {
    if (current.type !== 'simple') return;
    const declares = ['local', 'typeset', 'declare'].includes(staticText(current.words[0]));
    for (const item of current.assignments) { const index = paramIndex(item.value); if (index !== null) locals.set(item.name, index); }
    if (declares) for (const each of current.words.slice(1)) {
      const match = /^([A-Za-z_]\w*)=/.exec(each.parts[0]?.type === 'literal' ? each.parts[0].value : '');
      if (!match) continue;
      const index = paramIndex({ parts: each.parts.slice(each.parts[0].value === `${match[1]}=` ? 1 : 0) });
      if (index !== null) locals.set(match[1], index);
    }
  });
  const params = [];
  const collect = (parts) => { for (const part of parts) { if (part.type === 'param') params.push(part); if (part.type === 'dquoted') collect(part.parts); } };
  collect(word.parts);
  for (const part of params) {
    if (/^[1-9]$/.test(part.name)) return Number(part.name);
    if (part.name === '*' || part.name === '@') return 0;
    if (locals.has(part.name)) return locals.get(part.name);
  }
  return null;
}

function paramIndex(value) {
  const part = value?.parts?.length === 1 ? (value.parts[0].type === 'dquoted' && value.parts[0].parts.length === 1 ? value.parts[0].parts[0] : value.parts[0]) : null;
  return part?.type === 'param' && /^[1-9]$/.test(part.name ?? '') && (!part.op || part.op === ':-' || part.op === '-') ? Number(part.name) : null;
}

/**
 * The calls of case helpers, as cases. Each statement of a list is one unit: a check helper call is one case, and a pass
 * report with its failure report in the same statement is one case. The commands since the previous case in the same list
 * are the case's action, so their references are the case's references. A check without its own action reads the result of
 * the action before it.
 */
function helperCases(body, helpers, functionNodes, references, dialect) {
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
      for (const call of units) cases.push(helperCase(call, refs, own, helpers, references, dialect));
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

function helperCase(call, actionRefs, items, helpers, references, dialect) {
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
      for (const reference of references({ ...inner, line: command.line }, null)) refs.add(reference);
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
