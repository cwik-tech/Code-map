// Facts of one parsed shell script: its functions with their complexity and failure exits, its commands with their unit and
// position, its variable assignments, its subcommand dispatch and its shell options. Pure: no file access, no execution.
import { staticText } from './parse.mjs';
import { childrenOf, isWord } from './walk.mjs';

/** The name of the unit for the code outside any function. */
export const scriptUnit = '(script)';

const declarationCommands = new Set(['local', 'typeset', 'declare', 'export', 'readonly', 'integer', 'float']);
const localCommands = new Set(['local', 'typeset', 'declare', 'integer', 'float']);

/**
 * `tree` is the result of parseShell. Each command is { words, assignments, redirects, line, unit, conditional, substitution }.
 * `unit` is the name of the enclosing function, or null at the top level.
 */
export function shellFacts(tree) {
  const functions = [], commands = [], assignments = [], cases = [], options = new Set();
  const script = { name: scriptUnit, line: 1, end: 1, cyclomatic: 1, cognitive: 0, nesting: 0, exits: [], statements: 0, calls: [] };
  const visit = (node, ctx) => {
    if (!node || typeof node !== 'object') return;
    if (isWord(node)) { for (const child of childrenOf(node)) visit(child, { ...ctx, substitution: true }); return; }
    const unit = ctx.unit;
    switch (node.type) {
      case 'function': {
        const names = node.names.length ? node.names : [`(anonymous ${node.line})`];
        const own = { name: names[0], aliases: names.slice(1), line: node.line, end: node.end, cyclomatic: 1, cognitive: 0, nesting: 0, exits: [], calls: [], parent: unit?.name === scriptUnit ? null : unit?.name ?? null, bats: !!node.bats, anonymous: !node.names.length };
        functions.push(own);
        if (!node.names.length) unit.statements++;
        visit(node.body, { unit: own, depth: 0, conditional: false, substitution: false, top: false });
        for (const word of node.args ?? []) visit(word, ctx);
        return;
      }
      case 'if': {
        node.clauses.forEach((clause, index) => {
          unit.cyclomatic++;
          unit.cognitive += index === 0 ? 1 + ctx.depth : 1;
          visit(clause.condition, { ...ctx, conditional: true });
          visit(clause.body, deeper(ctx, unit));
        });
        if (node.elseBody) { unit.cognitive++; visit(node.elseBody, deeper(ctx, unit)); }
        for (const target of (node.redirects ?? []).map((item) => item.target)) visit(target, ctx);
        return;
      }
      case 'loop': case 'for': {
        unit.cyclomatic++;
        unit.cognitive += 1 + ctx.depth;
        for (const word of node.words ?? []) visit(word, ctx);
        if (node.condition) visit(node.condition, { ...ctx, conditional: true });
        visit(node.body, deeper(ctx, unit));
        return;
      }
      case 'case': {
        unit.cognitive += 1 + ctx.depth;
        if (node.subject) visit(node.subject, ctx);
        cases.push({ node, unit: unit.name === scriptUnit ? null : unit.name, top: ctx.top });
        for (const arm of node.arms) {
          if (!(arm.patterns.length === 1 && staticText(arm.patterns[0]) === '*')) unit.cyclomatic++;
          visit(arm.body, deeper(ctx, unit));
        }
        return;
      }
      case 'andor': {
        let last = null;
        for (const { op } of node.rest) { unit.cyclomatic++; if (op !== last) unit.cognitive++; last = op; }
        visit(node.first, node.rest.length ? { ...ctx, conditional: true } : ctx);
        node.rest.forEach(({ pipeline }) => visit(pipeline, { ...ctx, conditional: true }));
        return;
      }
      case 'test': {
        unit.cyclomatic += node.operators;
        if (node.operators) unit.cognitive++;
        for (const child of childrenOf(node)) visit(child, ctx);
        return;
      }
      case 'list': {
        for (const item of node.items) {
          if (ctx.top && unit === script && !isDefinitionOnly(item)) script.statements++;
          visit(item, ctx);
        }
        return;
      }
      case 'simple': {
        const command = { words: node.words, assignments: node.assignments, redirects: node.redirects, line: node.line, unit: unit.name === scriptUnit ? null : unit.name, conditional: ctx.conditional, substitution: ctx.substitution };
        commands.push(command);
        recordAssignments(node, command, assignments);
        const name = staticText(node.words[0]);
        if (name === 'set' || name === 'setopt') for (const word of node.words.slice(1)) for (const option of optionNames(name, staticText(word))) options.add(option);
        const exit = failureExit(name, node.words[1]);
        if (exit) unit.exits.push({ line: node.line, kind: exit });
        if (name !== null) unit.calls.push({ name, line: node.line });
        for (const child of childrenOf(node)) visit(child, ctx);
        return;
      }
      default:
        for (const child of childrenOf(node)) visit(child, node.type === 'group' || node.type === 'subshell' ? ctx : ctx);
    }
  };
  visit(tree.body, { unit: script, depth: 0, conditional: false, substitution: false, top: true });
  for (const unit of [script, ...functions]) unit.nesting = unit.maxDepth ?? 0;
  script.end = Math.max(1, ...commands.map((command) => command.line));
  // A function that exits with a failure status makes each call of it a failure exit, as `die "text"` does.
  const exiting = new Set(functions.filter((unit) => unit.exits.some((exit) => exit.kind === 'exit')).map((unit) => unit.name));
  for (const unit of [script, ...functions]) for (const call of unit.calls) {
    if (exiting.has(call.name) && call.name !== unit.name && !unit.exits.some((exit) => exit.line === call.line)) unit.exits.push({ line: call.line, kind: 'exit', via: call.name });
  }
  for (const unit of [script, ...functions]) { unit.exits.sort((a, b) => a.line - b.line); delete unit.maxDepth; }
  return { functions, script, commands, assignments, dispatch: dispatchOf(cases, functions, assignments), options: [...options].sort() };
}

/** A context one nesting level deeper. The unit keeps its deepest level. */
function deeper(ctx, unit) {
  const depth = ctx.depth + 1;
  unit.maxDepth = Math.max(unit.maxDepth ?? 0, depth);
  return { ...ctx, depth, conditional: true };
}

/** A statement that only defines functions or assigns variables, so it adds no top-level behavior. */
function isDefinitionOnly(item) {
  const commands = item.first.commands;
  if (item.rest.length || commands.length !== 1) return false;
  const command = commands[0];
  if (command.type === 'function') return !command.anonymous;
  if (command.type !== 'simple') return false;
  if (!command.words.length) return true;
  const name = staticText(command.words[0]);
  return name !== null && (declarationCommands.has(name) || name === 'set' || name === 'setopt' || name === 'zmodload' || name === 'autoload' || name === 'emulate');
}

/** `exit 2` and `return 1` with a literal status other than 0. */
function failureExit(name, argument) {
  if (name !== 'exit' && name !== 'return') return null;
  const status = staticText(argument);
  return status !== null && /^[0-9]+$/.test(status) && Number(status) !== 0 ? name : null;
}

/** Shell options from `set -euo pipefail`, `set -o errexit` and `setopt err_exit pipe_fail`, with zsh names normalized. */
function optionNames(command, text) {
  if (text === null) return [];
  if (command === 'setopt') return [text.toLowerCase().replace(/_/g, '')];
  if (/^-[a-zA-Z]+$/.test(text)) return [...text.slice(1)].map((flag) => ({ e: 'errexit', u: 'nounset', x: 'xtrace', f: 'noglob' })[flag]).filter(Boolean);
  return /^[a-z]+$/.test(text) && !['o'].includes(text) ? [text] : [];
}

/**
 * Assignments as { name, value, line, unit, local }. `value` is the word, or null for an array or a value that a command
 * sets at run time (read, for, getopts).
 */
function recordAssignments(node, command, assignments) {
  for (const item of node.assignments) assignments.push({ name: item.name, value: item.value?.array || item.index ? null : item.value, line: item.line, unit: command.unit, local: false });
  const name = staticText(node.words[0]);
  if (!declarationCommands.has(name)) return;
  for (const word of node.words.slice(1)) {
    const split = splitAssignment(word);
    if (!split) {
      const plain = staticText(word);
      if (plain && /^[A-Za-z_][A-Za-z0-9_]*$/.test(plain) && localCommands.has(name)) assignments.push({ name: plain, value: { parts: [], text: '', line: word.line }, line: word.line, unit: command.unit, local: command.unit !== null });
      continue;
    }
    assignments.push({ name: split.name, value: word.array ? null : split.value, line: word.line, unit: command.unit, local: localCommands.has(name) && command.unit !== null });
  }
}

/** `name=value` as one word, split into the name and the value word. */
export function splitAssignment(word) {
  const first = word.parts[0];
  if (!first || first.type !== 'literal') return null;
  const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(first.value);
  if (!match) return null;
  const rest = first.value.slice(match[0].length);
  return { name: match[1], value: { parts: [...(rest ? [{ type: 'literal', value: rest }] : []), ...word.parts.slice(1)], text: word.text.slice(word.text.indexOf('=') + 1), line: word.line } };
}

/**
 * The subcommand dispatch of a script: a top-level `case` on "$1", or on a variable set from "$1", whose arms call functions
 * of the script. Returns { arms: [{ words, functions, line }], fallback: functions of the "*" arm } or null.
 */
function dispatchOf(cases, functions, assignments) {
  const known = new Set(functions.flatMap((unit) => [unit.name, ...unit.aliases]));
  const fromFirst = (word) => {
    const part = singleParam(word);
    if (!part) return false;
    if (part.name === '1' && (!part.op || part.op === ':-' || part.op === '-')) return true;
    const sets = assignments.filter((item) => item.name === part.name && item.unit === null);
    return sets.length > 0 && sets.every((item) => item.value && singleParam(item.value)?.name === '1');
  };
  for (const { node, unit } of cases) {
    if (unit !== null || !node.subject || !fromFirst(node.subject)) continue;
    const arms = [];
    let fallback = [];
    for (const arm of node.arms) {
      const called = [...new Set(commandNames(arm.body).filter((name) => known.has(name)))];
      const words = arm.patterns.map(staticText);
      if (words.length === 1 && words[0] === '*') { fallback = called; continue; }
      arms.push({ words: words.filter((word) => word !== null && !/[*?[]/.test(word)), patterns: words.filter((word) => word !== null && /[*?[]/.test(word)), functions: called, line: arm.line });
    }
    if (arms.some((arm) => arm.functions.length)) return { arms, fallback };
  }
  return null;
}

/** A word that is one parameter expansion, quoted or not: `$1`, "${cmd}", ${1:-}. */
function singleParam(word) {
  if (!word || word.parts.length !== 1) return null;
  const part = word.parts[0].type === 'dquoted' && word.parts[0].parts.length === 1 ? word.parts[0].parts[0] : word.parts[0];
  return part.type === 'param' && part.name ? part : null;
}

/** The static names of the commands in a node, in source order. */
export function commandNames(node) {
  const names = [];
  const visit = (current) => {
    if (!current || typeof current !== 'object') return;
    if (current.type === 'simple') { const name = staticText(current.words[0]); if (name !== null) names.push(name); }
    if (current.type === 'function') return;
    for (const child of childrenOf(current)) visit(child);
  };
  visit(node);
  return names;
}
