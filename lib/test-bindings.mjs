// Bounded syntax for test aliases and registrar parameters. No registrar executes.
import ts from 'typescript';
import { importBindings, unwrap } from './source-metrics.mjs';
import { frameworkOf } from './test-helper-links.mjs';

const framework = /^(vitest|@jest\/globals|node:test|@playwright\/test|mocha|bun:test)$/;
const heads = new Set(['it', 'test', 'specify', 'describe', 'context', 'suite', 'fit', 'xit', 'xtest', 'xspecify', 'fdescribe', 'xdescribe']);
const caseHeadsSet = new Set(['it', 'test', 'specify', 'fit', 'xit', 'xtest', 'xspecify']);
const suiteHeadsSet = new Set(['describe', 'context', 'suite', 'fdescribe', 'xdescribe']);
const regHeadStatus = { fit: 'focused', fdescribe: 'focused', xit: 'skipped', xtest: 'skipped', xspecify: 'skipped', xdescribe: 'skipped' };
const regModStatus = { only: 'focused', skip: 'skipped', fixme: 'skipped', todo: 'todo', skipIf: 'conditional', runIf: 'conditional', fails: 'expected-failure', failing: 'expected-failure' };
const regMods = new Set(['only', 'skip', 'todo', 'fixme', 'concurrent', 'sequential', 'serial', 'parallel', 'fails', 'failing', 'shuffle', 'skipIf', 'runIf', 'each', 'for']);
const regOptStatus = { skip: 'skipped', todo: 'todo', only: 'focused', fails: 'expected-failure', failing: 'expected-failure' };

/** Follow at most four const aliases. Both ternary arms must name the same test family. */
export function testBinding(node, ctx, depth = 0) {
  if (depth > 4) return null;
  node = unwrap(node);
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'extend') {
    const owner = node.expression.expression;
    const binding = ts.isIdentifier(owner) && ctx.bindings.get(ctx.checker.getSymbolAtLocation(owner));
    if (binding?.target && !framework.test(binding.specifier)) return { fixture: binding };
    const base = testBinding(owner, ctx, depth + 1);
    return base?.head === 'test' ? base : null;
  }
  if (ts.isConditionalExpression(node)) {
    const left = testBinding(node.whenTrue, ctx, depth + 1), right = testBinding(node.whenFalse, ctx, depth + 1);
    return left && right && left.head === right.head ? { ...left, conditional: true } : null;
  }
  if (ts.isPropertyAccessExpression(node) && ['skip', 'only'].includes(node.name.text)) {
    const base = testBinding(node.expression, ctx, depth + 1);
    return base ? { ...base, status: node.name.text === 'skip' ? 'skipped' : 'focused' } : null;
  }
  if (!ts.isIdentifier(node)) return null;
  const symbol = ctx.checker.getSymbolAtLocation(node), binding = ctx.bindings.get(symbol);
  if (binding && framework.test(binding.specifier)) return { head: binding.imported === 'default' ? 'test' : binding.imported };
  const declaration = symbol?.valueDeclaration;
  if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer
    && (declaration.parent.flags & ts.NodeFlags.Const)) return testBinding(declaration.initializer, ctx, depth + 1);
  if (declaration && ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent)
    && ts.isParameter(declaration.parent.parent)) {
    const head = (declaration.propertyName ?? declaration.name).getText();
    return heads.has(head) ? { head, reason: 'Suite registrar receives the test functions as parameters.' } : null;
  }
  return heads.has(node.text) ? { head: node.text, ...(declaration && ts.isParameter(declaration) ? { reason: 'Suite registrar receives the test functions as parameters.' } : {}) } : null;
}

/** Which helper parameters occur in the checked operand. Expected operands are excluded. */
export function parameterIndices(node, ctx) {
  const indices = new Set();
  const visit = (child) => {
    if (ts.isIdentifier(child)) {
      const index = ctx.parameters?.get(ctx.checker.getSymbolAtLocation(child));
      if (index !== undefined) indices.add(index);
    }
    ts.forEachChild(child, visit);
  };
  if (node) visit(node);
  return [...indices];
}

const isFn = (node) => ts.isArrowFunction(node) || ts.isFunctionExpression(node);

/** Indexes local helper functions and local object-literal callback maps for test bodies. */
export function localHelpers(source, checker) {
  const helpers = new Map();
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) helpers.set(checker.getSymbolAtLocation(node.name), node);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && isFn(node.initializer)) {
      helpers.set(checker.getSymbolAtLocation(node.name), node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  helpers.delete(undefined);
  return helpers;
}

/** Maps local object-literal symbols to their callback properties (methods, arrow/function values, or local helper refs). */
export function localCallbackProps(source, checker, helpers) {
  const maps = new Map();
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrap(node.initializer);
      if (ts.isObjectLiteralExpression(init)) {
        const props = new Map();
        for (const prop of init.properties) {
          if (ts.isMethodDeclaration(prop) && prop.body && (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))) {
            props.set(prop.name.text, prop);
          } else if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))) {
            const val = unwrap(prop.initializer);
            if (isFn(val)) props.set(prop.name.text, val);
            else if (ts.isIdentifier(val)) {
              const fn = helpers.get(checker.getSymbolAtLocation(val));
              if (fn?.body) props.set(prop.name.text, fn);
            }
          } else if (ts.isShorthandPropertyAssignment(prop)) {
            const fn = helpers.get(checker.getShorthandAssignmentValueSymbol(prop));
            if (fn?.body) props.set(prop.name.text, fn);
          }
        }
        const symbol = checker.getSymbolAtLocation(node.name);
        if (symbol && props.size) maps.set(symbol, props);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return maps;
}

/** Resolves the callback argument of a test/suite call, distinguishing missing callbacks (todo) from unresolved expressions. */
export function resolveTestCallback(args, ctx) {
  const candidates = [...args].slice(1).reverse().filter((arg) => !ts.isObjectLiteralExpression(arg) && !ts.isNumericLiteral(arg));
  if (!candidates.length) return { hasCallback: false, body: null, bodyKnown: false };
  for (const arg of candidates) {
    if (isFn(arg)) return { hasCallback: true, body: arg, bodyKnown: true };
    if (ts.isIdentifier(arg)) {
      const fn = ctx.helpers.get(ctx.checker.getSymbolAtLocation(arg));
      if (fn?.body) return { hasCallback: true, body: fn, bodyKnown: true };
    } else if (ts.isPropertyAccessExpression(arg) && ts.isIdentifier(arg.expression)) {
      const fn = ctx.callbackProps?.get(ctx.checker.getSymbolAtLocation(arg.expression))?.get(arg.name.text);
      if (fn?.body) return { hasCallback: true, body: fn, bodyKnown: true };
    } else if (ts.isElementAccessExpression(arg) && ts.isIdentifier(arg.expression) && ts.isStringLiteralLike(arg.argumentExpression)) {
      const fn = ctx.callbackProps?.get(ctx.checker.getSymbolAtLocation(arg.expression))?.get(arg.argumentExpression.text);
      if (fn?.body) return { hasCallback: true, body: fn, bodyKnown: true };
    }
  }
  return { hasCallback: true, body: null, bodyKnown: false };
}

/** Select the actual exported helper, including aliases and named default functions. */
export function exportedHelper(source, checker, name) {
  const module = checker.getSymbolAtLocation(source);
  const exported = module && checker.getExportsOfModule(module).find((symbol) => symbol.name === name);
  const declaration = (exported?.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported)?.valueDeclaration;
  if (declaration && ts.isFunctionDeclaration(declaration)) return declaration;
  const value = declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : null;
  return value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) ? value : null;
}

/** Modules replaced with `vi.mock`, `jest.mock` or node:test `mock.module`: references to them do not reach real code. */
export function mockedTargets(source, resolve) {
  const targets = new Set();
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.arguments.length && ts.isStringLiteralLike(node.arguments[0])) {
      const name = node.expression.name.text, owner = node.expression.expression.getText();
      if ((/^(vi|jest)$/.test(owner) && /^(mock|doMock|unstable_mockModule)$/.test(name)) || (name === 'module' && /(^|\.)mock$/.test(owner))) {
        const target = resolve(source.fileName, node.arguments[0].text);
        if (target) targets.add(target);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return targets;
}

/** Detects exported test/suite wrapper functions and `.extend(...)` fixtures backed by a recognized test framework. */
export function exportedRegistrars(source, checker, resolve) {
  if (source.text.length > 262144 || !/\b(test|it|specify|describe|suite|context|extend)\b/.test(source.text)) return null;
  const mod = checker.getSymbolAtLocation(source);
  if (!mod) return null;
  const bindings = importBindings(source, checker, resolve), fw = frameworkOf(source);
  const recognized = fw !== 'unknown' || [...bindings.values()].some((b) => framework.test(b.specifier));
  const ctx = { source, checker, bindings }, found = {};
  const matchCall = (node) => {
    let callee = node.expression, status = 'active', expectedFailure = false;
    if (ts.isCallExpression(callee) && ts.isPropertyAccessExpression(callee.expression) && regMods.has(callee.expression.name.text)) {
      const kind = callee.expression.name.text;
      status = regModStatus[kind] ?? status;
      expectedFailure ||= kind === 'fails' || kind === 'failing';
      callee = callee.expression.expression;
    }
    const parts = [];
    while (ts.isPropertyAccessExpression(callee)) { parts.unshift(callee.name.text); callee = callee.expression; }
    if (!ts.isIdentifier(callee)) return null;
    const sym = checker.getSymbolAtLocation(callee), binding = bindings.get(sym);
    const imp = binding && framework.test(binding.specifier) ? binding.imported : null;
    const alias = testBinding(callee, ctx);
    if (!imp && (!alias || (!alias.reason && sym?.valueDeclaration && !ts.isVariableDeclaration(sym.valueDeclaration)))) return null;
    if (!imp && alias && !alias.reason && !sym?.valueDeclaration && !bindings.size) return null;
    const head = imp === '*' ? parts.shift() ?? '' : imp === 'default' ? 'test' : imp ?? alias?.head ?? callee.text;
    let role = caseHeadsSet.has(head) ? 'case' : suiteHeadsSet.has(head) ? 'suite' : null;
    if (head === 'test' && parts[0] === 'describe') { role = 'suite'; parts.shift(); }
    if (!role || !parts.every((p) => regMods.has(p))) return null;
    status = alias?.conditional ? 'conditional' : regHeadStatus[head] ?? status;
    for (const part of parts) { status = regModStatus[part] ?? status; expectedFailure ||= part === 'fails' || part === 'failing'; }
    for (const option of node.arguments.filter(ts.isObjectLiteralExpression)) for (const prop of option.properties) {
      const assignment = ts.isPropertyAssignment(prop), named = assignment || ts.isShorthandPropertyAssignment(prop);
      const name = named && (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name)) ? prop.name.text : null;
      const value = assignment ? prop.initializer : null;
      if (!regOptStatus[name] || value?.kind === ts.SyntaxKind.FalseKeyword) continue;
      expectedFailure ||= name === 'fails' || name === 'failing';
      status = value && (value.kind === ts.SyntaxKind.TrueKeyword || ts.isStringLiteralLike(value)) ? regOptStatus[name] : 'conditional';
    }
    return { role, status, expectedFailure, framework: fw };
  };
  for (const sym of checker.getExportsOfModule(mod)) {
    const target = sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;
    const decl = target?.valueDeclaration;
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer && ts.isCallExpression(decl.initializer)
      && ts.isPropertyAccessExpression(decl.initializer.expression) && decl.initializer.expression.name.text === 'extend') {
      const base = testBinding(decl.initializer, ctx);
      if (base?.fixture) { found[sym.name] = { fixture: base.fixture }; continue; }
      if (base && caseHeadsSet.has(base.head)) {
        found[sym.name] = { role: 'case', status: base.conditional ? 'conditional' : base.status ?? 'active', expectedFailure: false, framework: fw };
        continue;
      }
    }
    if (!recognized) continue;
    const fn = exportedHelper(source, checker, sym.name);
    if (!fn?.body) continue;
    let matched = null;
    const walk = (node) => { if (matched) return; if (ts.isCallExpression(node)) matched = matchCall(node); if (!matched) ts.forEachChild(node, walk); };
    walk(fn.body);
    if (matched) found[sym.name] = matched;
  }
  return Object.keys(found).length ? found : null;
}
