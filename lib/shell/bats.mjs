// Bats invokes Node directly or supplies a script through standard input. Never execute either form.
import ts from 'typescript';
import { localChecker, importBindings, unwrap } from '../source-metrics.mjs';
import { assertionOf } from '../test-assertions.mjs';
import { localHelpers } from '../test-bindings.mjs';
import { classify } from './commands.mjs';
import { staticText } from './walk.mjs';

/** Include literal CommonJS loads in the same symbol map as ES imports. */
function nodeBindings(source, checker) {
  const bindings = importBindings(source, checker, () => null);
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)) {
      const { expression, arguments: args } = node.initializer;
      if (ts.isIdentifier(expression) && expression.text === 'require' && !checker.getSymbolAtLocation(expression)?.valueDeclaration
        && args.length === 1 && ts.isStringLiteralLike(args[0])) {
        const add = (name, imported) => {
          const symbol = ts.isIdentifier(name) && checker.getSymbolAtLocation(name);
          if (symbol) bindings.set(symbol, { specifier: args[0].text, imported });
        };
        if (ts.isObjectBindingPattern(node.name)) {
          for (const part of node.name.elements) if (!part.dotDotDotToken) add(part.name, (part.propertyName ?? part.name).text);
        } else add(node.name, '*');
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return bindings;
}

/** Inspect top-level calls and the local functions that those calls reach. */
function nodeChecks(text) {
  if (text === undefined || text.length > 262144) return { assertions: 0, unknown: true };
  const source = ts.createSourceFile('input.mjs', text, ts.ScriptTarget.Latest, true);
  if (source.parseDiagnostics.length) return { assertions: 0, unknown: true };
  const checker = localChecker(source), helpers = localHelpers(source, checker);
  const ctx = { checker, source, helpers, bindings: nodeBindings(source, checker) };
  const seen = new Set(), pending = [source];
  let assertions = 0, unknown = false;
  function visit(node) {
    if (ts.isFunctionLike(node)) return;
    if (ts.isCallExpression(node)) {
      let target = unwrap(node.expression);
      if (ts.isFunctionExpression(target) || ts.isArrowFunction(target)) pending.push(target.body);
      if (ts.isPropertyAccessExpression(target) && ['forEach', 'map', 'some', 'every'].includes(target.name.text)) {
        const callback = node.arguments[0];
        if (callback && (ts.isFunctionExpression(callback) || ts.isArrowFunction(callback))) pending.push(callback.body);
      }
      const fn = ts.isIdentifier(target) && helpers.get(checker.getSymbolAtLocation(target));
      if (fn && !seen.has(fn)) { seen.add(fn); pending.push(fn.body); }
      if (assertionOf(node, ctx)) assertions++;
      while (ts.isPropertyAccessExpression(target)) target = target.expression;
      const binding = ts.isIdentifier(target) && checker.getSymbolAtLocation(target)?.valueDeclaration;
      const variable = binding && ts.isBindingElement(binding) ? binding.parent.parent : binding;
      const initial = variable && ts.isVariableDeclaration(variable) && variable.initializer;
      const imported = initial && ts.isAwaitExpression(initial) && ts.isCallExpression(initial.expression)
        && initial.expression.expression.kind === ts.SyntaxKind.ImportKeyword;
      const origin = ts.isIdentifier(target) && ctx.bindings.get(checker.getSymbolAtLocation(target))?.specifier;
      if (origin && origin.startsWith('.') || imported || ts.isElementAccessExpression(target) && !ts.isStringLiteralLike(target.argumentExpression)
        || origin === 'node:test') unknown = true;
    }
    ts.forEachChild(node, visit);
  }
  while (pending.length) visit(pending.pop());
  return { assertions, unknown };
}

/** A numeric guard inside a polling loop bounds the sleep between condition checks. */
export function boundedPoll(node) {
  if (node.type !== 'loop') return false;
  const direct = (list) => list.items.filter((item) => !item.rest.length && item.first.commands.length === 1)
    .map((item) => item.first.commands[0]).filter((command) => command.type === 'simple');
  const body = direct(node.body), counters = new Set();
  for (const command of body) if (!command.words.length) {
    for (const { name, value } of command.assignments) {
      if (value.text?.replace(/\s/g, '') === '$((' + name + '+1))') counters.add(name);
    }
  }
  const guards = node.kind === 'while' ? [...body, ...direct(node.condition)] : body;
  return guards.some(({ words }) => ['[', 'test'].includes(staticText(words[0]))
    && counters.has(words[1]?.text.replace(/^"?\$|"$|[{}]/g, ''))
    && ['-lt', '-le'].includes(staticText(words[2])) && /^[0-9]+$/.test(staticText(words[3])));
}

/** The Bats run wrapper captures the exit status. Only a direct command checks it here. */
export function batsEvidence(item, current, name, own) {
  if (name === 'grep' && current.words.some((w) => /^(-[a-zA-Z]*q[a-zA-Z]*|--quiet)$/.test(staticText(w)))) item.assertions++;
  if (name === 'awk' && /\bEND\s*\{[^}]*\bexit\s+[^}]*\?\s*0\s*:\s*[1-9]/.test(staticText(current.words[1]))) item.assertions++;
  if (!['node', 'env', 'timeout', 'command', 'exec'].includes(name)) return;
  const action = classify({ dialect: 'bats', test: true, functions: new Map(), evaluate: () => null }, current);
  if (action.interpreter !== 'node' && action.name !== 'node') return;
  if (action.kind === 'tool' && !action.stdin || action.kind === 'run' && !own.length && /^"?\$\{?\w+\}?"?$/.test(action.word.text)) item.bodyKnown = false;
  const input = current.redirects?.findLast((r) => (!r.fd || r.fd === '0') && r.op.startsWith('<'));
  if (action.stdin && input?.heredoc) {
    const checks = nodeChecks(input.heredoc.body);
    item.assertions += checks.assertions;
    if (checks.unknown) item.bodyKnown = false;
  }
  if (action.kind === 'run') for (const ref of own) {
    if (/\.[cm]?js#\*$/.test(ref)) (item.nodeScripts ??= []).push(ref.slice(0, -2));
  }
}

/** Resolve script paths against the same snapshot as the Bats file. Parse each adapter once. */
export function resolveNodeChecks(files, texts) {
  const cache = new Map();
  for (const file of files) for (const item of file.testScan.cases) {
    for (const path of item.nodeScripts ?? []) {
      if (!cache.has(path)) cache.set(path, nodeChecks(texts.get(path)));
      const facts = cache.get(path);
      item.assertions += facts.assertions;
      if (facts.unknown) item.bodyKnown = false;
    }
  }
}
