// Bounded syntax for test aliases and registrar parameters. No registrar executes.
import ts from 'typescript';
import { unwrap } from './source-metrics.mjs';

const framework = /^(vitest|@jest\/globals|node:test|@playwright\/test|mocha|bun:test)$/;
const heads = new Set(['it', 'test', 'specify', 'describe', 'context', 'suite', 'fit', 'xit', 'xtest', 'xspecify', 'fdescribe', 'xdescribe']);

/** Follow at most four const aliases. Both ternary arms must name the same test family. */
export function testBinding(node, ctx, depth = 0) {
  if (depth > 4) return null;
  node = unwrap(node);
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
