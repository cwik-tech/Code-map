// The ad hoc check helpers of a shell test: local functions that count or print passes and failures, and the argument that
// names each case. Static only: lib/shell/tests.mjs turns the calls of these helpers into cases.
import { staticText } from './parse.mjs';
import { childrenOf } from './walk.mjs';

const passText = /^\s*(?:ok|pass(?:ed)?|success|✓|✔|\[ok\]|\[pass\])(?![A-Za-z])/i;
const failText = /^\s*(?:not ok|fail(?:ed|ure)?|error|✗|✘|\[fail\])(?![A-Za-z])/i;
const passCounter = /^(?:pass(?:ed|es)?|oks?|successes|succeeded|n_?pass|pass(?:ed)?_?count)$/i;
const failCounter = /^(?:fail(?:ed|s|ures?)?|errors?|bad|n_?fail|fail(?:ed)?_?count)$/i;

/**
 * Local functions that report a test result, by name: { kind, nameArgument, evaluates }. `kind` is "check" (the function
 * reports a pass and a failure), "pass" or "fail". `nameArgument` is the position of the case name (0 for all arguments).
 * A function that calls a reporter with one of its own arguments becomes a check helper too.
 */
export function caseHelpers(functionNodes) {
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

const batsRunFlags = new Set(['--separate-stderr', '--keep-empty-lines']);

/** Classifies Bats `run` status flags (`!`, `-0`, `-[1-9][0-9]*`) after optional `run` flags. */
export function batsRunCheck(words) {
  for (let i = 1; i < words.length; i++) {
    const token = staticText(words[i]);
    if (token === null) return null;
    if (batsRunFlags.has(token)) continue;
    if (token === '-0') return { assertion: true, failure: false };
    if (token === '!' || /^-[1-9][0-9]*$/.test(token)) return { assertion: true, failure: true };
    return null;
  }
  return null;
}

/** True when a command executed after `||` exits a test function or script with failure. */
export function isGuardedFailure(command) {
  const head = staticText(command.words[0]);
  if (head === 'false') return true;
  if (head === 'return' || head === 'exit') {
    const status = staticText(command.words[1]);
    return status === null || status !== '0';
  }
  return false;
}
