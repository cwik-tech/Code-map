// Facts of one parsed shell script: its functions with their complexity and failure exits, its commands with their unit and
// position, its variable assignments, its subcommand dispatch and its shell options. Pure: no file access, no execution.
import { dispatchOf } from './dispatch.mjs';
import { childrenOf, isWord, staticText } from './walk.mjs';

/** The name of the unit for the code outside any function. */
export const scriptUnit = '(script)';

const declarationCommands = new Set(['local', 'typeset', 'declare', 'export', 'readonly', 'integer', 'float']);
const localCommands = new Set(['local', 'typeset', 'declare', 'integer', 'float']);

/**
 * `tree` is the result of parseShell. Each command is { node, seq, words, assignments, redirects, line, unit, conditional,
 * substitution }. `unit` is the name of the enclosing function, or null at the top level. `seq` orders the commands and the
 * assignments in source order, also within one line.
 */
export function shellFacts(tree) {
  const functions = [], commands = [], assignments = [], cases = [], options = new Set();
  let seq = 0;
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
        // A loop variable gets its values at run time, so its value is unknown in and after the loop.
        for (const name of node.variables ?? []) if (!ctx.subshell) assignments.push({ name, value: null, seq: ++seq, line: node.line, unit: unit.name === scriptUnit ? null : unit.name, local: false, conditional: true });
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
        const command = { node, seq: ++seq, words: node.words, assignments: node.assignments, redirects: node.redirects, line: node.line, unit: unit.name === scriptUnit ? null : unit.name, conditional: ctx.conditional, substitution: ctx.substitution };
        commands.push(command);
        // A substitution or a subshell runs in a child shell, so its assignments do not reach the script.
        if (!ctx.substitution && !ctx.subshell) recordAssignments(node, command, assignments);
        const name = staticText(node.words[0]);
        if (name === 'set' || name === 'setopt') for (const word of node.words.slice(1)) for (const option of optionNames(name, staticText(word))) options.add(option);
        const exit = failureExit(name, node.words[1]);
        if (exit) unit.exits.push({ line: node.line, kind: exit });
        if (name !== null) unit.calls.push({ name, line: node.line });
        for (const child of childrenOf(node)) visit(child, ctx);
        return;
      }
      default:
        for (const child of childrenOf(node)) visit(child, node.type === 'subshell' ? { ...ctx, subshell: true } : ctx);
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

const isName = (text) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(text ?? '');
/** The literal text at the start of a word, up to its first expansion: "ans?$q" gives "ans?". */
const leadingText = (word) => {
  let text = '';
  for (const part of word.parts.flatMap((item) => item.type === 'dquoted' ? item.parts : [item])) { if (part.type !== 'literal' && part.type !== 'quoted') break; text += part.value; }
  return text;
};
// Commands that set variables at run time, with the names that they set. Their values are unknown after the command.
const runtimeWriters = {
  read: (words) => words.map((word) => /^([A-Za-z_]\w*)(?:\?|$)/.exec(leadingText(word))?.[1]).filter(Boolean),
  getopts: (words) => [staticText(words[1])].filter(isName),
  mapfile: (words) => words.map(staticText).filter(isName).slice(-1),
  readarray: (words) => words.map(staticText).filter(isName).slice(-1),
  vared: (words) => words.map(staticText).filter(isName).slice(-1),
  unset: (words) => words.map(staticText).filter(isName),
  printf: (words) => { const index = words.findIndex((word) => staticText(word) === '-v'); return index < 0 ? [] : [staticText(words[index + 1])].filter(isName); },
};

/**
 * Assignments as { name, value, seq, line, unit, local, conditional }. `value` is the word, or null for an array or a value
 * that a command sets at run time. A prefix assignment such as `p=x cmd` is part of that command's environment only.
 */
function recordAssignments(node, command, assignments) {
  const base = { seq: command.seq, unit: command.unit, conditional: command.conditional };
  if (!node.words.length) for (const item of node.assignments) assignments.push({ ...base, name: item.name, value: item.value?.array || item.index ? null : item.value, line: item.line, local: false });
  const name = staticText(node.words[0]);
  if (Object.hasOwn(runtimeWriters, name)) {
    for (const target of runtimeWriters[name](node.words.slice(1))) assignments.push({ ...base, name: target, value: null, line: node.line, local: false });
    return;
  }
  if (!declarationCommands.has(name)) return;
  for (const word of node.words.slice(1)) {
    const split = splitAssignment(word);
    if (!split) {
      const plain = staticText(word);
      if (isName(plain) && localCommands.has(name)) assignments.push({ ...base, name: plain, value: { parts: [], text: '', line: word.line }, line: word.line, local: command.unit !== null });
      continue;
    }
    assignments.push({ ...base, name: split.name, value: word.array ? null : split.value, line: word.line, local: localCommands.has(name) && command.unit !== null });
  }
}

/** `name=value` as one word, split into the name and the value word. */
function splitAssignment(word) {
  const first = word.parts[0];
  if (!first || first.type !== 'literal') return null;
  const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(first.value);
  if (!match) return null;
  const rest = first.value.slice(match[0].length);
  return { name: match[1], value: { parts: [...(rest ? [{ type: 'literal', value: rest }] : []), ...word.parts.slice(1)], text: word.text.slice(word.text.indexOf('=') + 1), line: word.line } };
}
