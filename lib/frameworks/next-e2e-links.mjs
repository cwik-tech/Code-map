// Matches static/template URL paths in Playwright and API tests to Next.js routes as candidate links (never executed coverage).
import ts from 'typescript';
import { scriptKind } from '../analyze.mjs';
import { parameter } from './next-routes.mjs';

const httpMethods = new Set(['get', 'post', 'put', 'patch', 'delete', 'head']);

function lineOf(source, node) {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

/** Converts a raw URL or path literal (or template) into a normalized pathname like `/api/orders/[param]`. */
function normalizeUrlPath(raw) {
  if (typeof raw !== 'string') return null;
  let value = raw.trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) {
    const slash = value.indexOf('/', value.indexOf('://') + 3);
    if (slash < 0) return '/';
    value = value.slice(slash);
  } else if (!value.startsWith('/')) {
    return null;
  }
  const cut = value.search(/[?#]/);
  const path = cut >= 0 ? value.slice(0, cut) : value;
  return path.startsWith('/') ? (path.replace(/\/+$/, '') || '/') : null;
}

function templateToPath(node) {
  if (ts.isStringLiteralLike(node)) return normalizeUrlPath(node.text);
  if (!ts.isTemplateExpression(node)) return null;
  let raw = node.head.text;
  // Ignore leading dynamic origin expressions like `${baseUrl}/api/items`.
  if (!raw && node.templateSpans.length) {
    raw = node.templateSpans.map((span, i) => (i === 0 ? '' : '[param]') + span.literal.text).join('');
  } else {
    raw += node.templateSpans.map((span) => `[param]${span.literal.text}`).join('');
  }
  return normalizeUrlPath(raw);
}

/** Matches a candidate test pathname against a Next.js route pattern (supporting `[id]`, `[...slug]`, `[[...slug]]`). */
function routeMatches(pattern, candidate) {
  if (pattern === candidate) return true;
  const expected = pattern.split('/').filter(Boolean), actual = candidate.split('/').filter(Boolean);
  let i = 0;
  for (const segment of expected) {
    const param = parameter(segment);
    if (param?.kind === 'optional-catch-all') return true;
    if (param?.kind === 'catch-all') return i < actual.length;
    if (i >= actual.length) return false;
    if (!param && actual[i] !== segment && actual[i] !== '[param]') return false;
    i++;
  }
  return i === actual.length;
}

/** Extracts URL call targets from one test file AST. */
function urlCallsIn(path, text) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind(path));
  const calls = [];
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const expr = node.expression;
      let method = null;
      if (ts.isPropertyAccessExpression(expr)) {
        const name = expr.name.text;
        if (name === 'goto') method = 'GET';
        else if (httpMethods.has(name)) method = name.toUpperCase();
      } else if (ts.isIdentifier(expr) && expr.text === 'fetch') {
        method = 'FETCH';
      }
      if (method) {
        const url = templateToPath(node.arguments[0]);
        if (url) calls.push({ url, method, line: lineOf(source, node) });
      }
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL' && node.arguments?.length) {
      const url = templateToPath(node.arguments[0]);
      if (url) calls.push({ url, method: 'URL', line: lineOf(source, node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

/** Links Playwright/E2E/API test files to Next.js routes as candidate links without claiming executed coverage. */
export function linkE2eRoutes(routes, testPaths, texts) {
  const endpoints = (routes ?? []).filter((route) => ['page', 'route', 'api'].includes(route.kind) && typeof route.url === 'string');
  if (!endpoints.length) return [];
  const links = [], seen = new Set();
  for (const testPath of testPaths) {
    if (!/\.[cm]?[jt]sx?$/.test(testPath)) continue;
    const text = texts.get(testPath);
    if (!text || (!text.includes('goto') && !text.includes('request.') && !text.includes('fetch') && !text.includes('new URL'))) continue;
    for (const call of urlCallsIn(testPath, text)) {
      for (const route of endpoints) {
        if (!routeMatches(route.url, call.url)) continue;
        const key = `${route.path}\0${testPath}\0${call.line}\0${call.url}`;
        if (seen.has(key)) continue;
        seen.add(key);
        links.push({ routePath: route.path, routeUrl: route.url, url: call.url, testPath, line: call.line, method: call.method, kind: 'e2e-route-candidate' });
      }
    }
  }
  return links.sort((a, b) => a.routePath.localeCompare(b.routePath) || a.testPath.localeCompare(b.testPath) || a.line - b.line);
}
