// Pairs Rust `#[tauri::command]` handlers with frontend TS/JS `invoke('...')` calls for navigation-only indexing.
import ts from 'typescript';
import { scriptKind } from '../analyze.mjs';

function lineOf(source, node) {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

/** Collects `invoke('command')` call sites in TS/JS files that import Tauri APIs or call `window.__TAURI__`. */
function frontendInvokes(texts) {
  const calls = [];
  for (const [path, text] of texts) {
    if (!/\.[cm]?[jt]sx?$/.test(path) || !text.includes('invoke')) continue;
    const hasTauri = text.includes('@tauri-apps/') || text.includes('__TAURI__');
    if (!hasTauri) continue;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind(path));
    const invokeNames = new Set();
    for (const stmt of source.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      if (!stmt.moduleSpecifier.text.startsWith('@tauri-apps/')) continue;
      for (const el of stmt.importClause?.namedBindings && ts.isNamedImports(stmt.importClause.namedBindings) ? stmt.importClause.namedBindings.elements : []) {
        if ((el.propertyName ?? el.name).text === 'invoke') invokeNames.add(el.name.text);
      }
    }
    const visit = (node) => {
      if (ts.isCallExpression(node) && node.arguments.length >= 1) {
        const expr = node.expression;
        const matched = (ts.isIdentifier(expr) && invokeNames.has(expr.text))
          || (ts.isPropertyAccessExpression(expr) && expr.name.text === 'invoke' && expr.expression.getText(source).includes('__TAURI__'));
        if (matched && ts.isStringLiteralLike(node.arguments[0])) {
          calls.push({ channel: node.arguments[0].text, path, line: lineOf(source, node), kind: 'invoke', process: 'frontend' });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return calls;
}

/** Collects handler names listed inside `tauri::generate_handler![...]` across Rust files. */
function registeredHandlers(rustTexts) {
  const registered = new Set();
  for (const text of rustTexts.values()) {
    for (const match of text.matchAll(/generate_handler!\s*\[([\s\S]*?)\]/g)) {
      for (const entry of match[1].split(',')) {
        const name = entry.trim().split('::').at(-1);
        if (name && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) registered.add(name);
      }
    }
  }
  return registered;
}

/** Builds Tauri command/channel navigation records pairing Rust handlers with frontend `invoke` calls. */
export function collectTauri(rust, texts, paths) {
  const configPaths = paths.filter((p) => /(?:^|\/)tauri\.conf\.json$/.test(p));
  const rustCommands = rust?.tauriCommands ?? [];
  const invokes = frontendInvokes(texts);
  if (!configPaths.length && !rustCommands.length && !invokes.length) return { detected: false, channels: [], configPaths: [] };

  const rustTexts = new Map([...texts].filter(([p]) => p.endsWith('.rs')));
  const registered = registeredHandlers(rustTexts);
  const byName = new Map();
  const ensure = (name) => {
    if (!byName.has(name)) byName.set(name, { channel: name, handlers: [], callers: [], registered: registered.has(name) });
    return byName.get(name);
  };
  for (const cmd of rustCommands) ensure(cmd.name).handlers.push({ path: cmd.path, line: cmd.line, signature: cmd.signature, process: 'rust-backend' });
  for (const call of invokes) ensure(call.channel).callers.push({ path: call.path, line: call.line, kind: call.kind, process: call.process });
  const channels = [...byName.values()].sort((a, b) => a.channel.localeCompare(b.channel));
  return { detected: true, configPaths, channels };
}
