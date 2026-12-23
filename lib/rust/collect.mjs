// Bounded, navigation-only Rust indexer: parses Cargo.toml crates and .rs items without running Cargo or emitting lint findings.
import { posix } from 'node:path';
import { lineCount } from '../git.mjs';
import { ignored } from '../project.mjs';
import { estimatedTokens } from './tokens.mjs';

/** Replaces comments and string/char literals with spaces while keeping newlines, so item scanning skips non-code text. */
function maskRust(text) {
  const out = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i], next = text[i + 1];
    if (c === '/' && next === '/') {
      while (i < n && text[i] !== '\n') { out.push(' '); i++; }
    } else if (c === '/' && next === '*') {
      let depth = 1; out.push(' ', ' '); i += 2;
      while (i < n && depth > 0) {
        if (text[i] === '/' && text[i + 1] === '*') { depth++; out.push(' ', ' '); i += 2; }
        else if (text[i] === '*' && text[i + 1] === '/') { depth--; out.push(' ', ' '); i += 2; }
        else { out.push(text[i] === '\n' ? '\n' : ' '); i++; }
      }
    } else if ((c === 'r' || (c === 'b' && next === 'r')) && (text[c === 'r' ? i + 1 : i + 2] === '#' || text[c === 'r' ? i + 1 : i + 2] === '"')) {
      let j = c === 'r' ? i + 1 : i + 2, hashes = 0;
      while (text[j] === '#') { hashes++; j++; }
      if (text[j] === '"') {
        while (i <= j) { out.push(' '); i++; }
        const close = `"${'#'.repeat(hashes)}`;
        while (i < n && !text.startsWith(close, i)) { out.push(text[i] === '\n' ? '\n' : ' '); i++; }
        for (let k = 0; k < close.length && i < n; k++, i++) out.push(' ');
      } else { out.push(c); i++; }
    } else if (c === '"' || (c === 'b' && next === '"')) {
      if (c === 'b') { out.push(' '); i++; }
      out.push(' '); i++;
      while (i < n && text[i] !== '"') {
        if (text[i] === '\\') { out.push(' ', text[i + 1] === '\n' ? '\n' : ' '); i += 2; }
        else { out.push(text[i] === '\n' ? '\n' : ' '); i++; }
      }
      if (i < n) { out.push(' '); i++; }
    } else if (c === '\'' && (text[i + 1] === '\\' || text[i + 2] === '\'')) {
      out.push(' '); i++;
      while (i < n && text[i] !== '\'') {
        if (text[i] === '\\') { out.push(' ', ' '); i += 2; }
        else { out.push(text[i] === '\n' ? '\n' : ' '); i++; }
      }
      if (i < n) { out.push(' '); i++; }
    } else { out.push(c); i++; }
  }
  return out.join('');
}

function docBefore(lines, lineIndex) {
  const docs = [];
  for (let i = lineIndex - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('#[')) continue;
    if (trimmed.startsWith('///')) docs.unshift(trimmed.slice(3).trim());
    else break;
  }
  return docs.join(' ').trim();
}

function purposeHeader(lines) {
  const docs = [];
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith('//!') || trimmed.startsWith('//')) docs.push(trimmed.replace(/^\/\/[!\/]?\s?/, ''));
    else if (trimmed === '') { if (docs.length) break; }
    else break;
  }
  return docs.join(' ').replace(/\s+/g, ' ').trim().slice(0, 240);
}

function parseCrateName(tomlText) {
  const pkg = /\[package\]([\s\S]*?)(?:\n\[|$)/.exec(tomlText);
  if (!pkg) return null;
  const match = /^\s*name\s*=\s*"([^"]+)"/m.exec(pkg[1]);
  return match ? match[1] : null;
}

const isRustTest = (path) => /(?:^|\/)tests\//.test(path) || /_test\.rs$/.test(path);
const itemRe = /^(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|const|unsafe|extern(?:\s+"[^"]*")?)\s+)*(fn|struct|enum|trait|type|const|static|mod)\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
const implRe = /^impl(?:<[^>]*>)?\s+(?:([A-Za-z_][A-Za-z0-9_:]*)\s+for\s+)?([A-Za-z_][A-Za-z0-9_:]*)/;
const macroDefRe = /^macro_rules!\s+([A-Za-z_][A-Za-z0-9_]*)\b/;

/** Scans one Rust file for declarations, module/use imports, `#[tauri::command]` handlers and macro uncertainty. */
function scanRustFile(path, text, crateName) {
  const rawLines = text.split(/\r?\n/), maskedLines = maskRust(text).split(/\r?\n/);
  const declarations = [], names = [], imports = [], tauriCommands = [];
  let braceDepth = 0, currentImpl = null, pendingTauri = false, unknownMacros = 0;

  for (let i = 0; i < maskedLines.length; i++) {
    const lineNo = i + 1, raw = rawLines[i].trim(), clean = maskedLines[i].trim();
    if (/^#\[\s*(?:tauri::)?command\b/.test(raw)) pendingTauri = true;
    if (clean.startsWith('use ')) {
      const m = /^use\s+([^;]+);/.exec(clean);
      if (m) imports.push(m[1].trim());
    }
    if (currentImpl && braceDepth < currentImpl.depth) currentImpl = null;

    const implMatch = implRe.exec(clean);
    if (implMatch && !clean.endsWith(';')) {
      const target = implMatch[2].split('::').at(-1);
      currentImpl = { target, depth: braceDepth + 1 };
    }
    const macroMatch = macroDefRe.exec(clean);
    if (macroMatch) {
      declarations.push({ name: macroMatch[1], kind: 'macro', line: lineNo, exported: /^pub\b/.test(clean) });
      names.push({ name: macroMatch[1], path, line: lineNo, kind: 'macro', exported: false, language: 'rust', consumers: [], signature: raw.slice(0, 140), documented: docBefore(rawLines, i).length > 0 });
    }
    const itemMatch = itemRe.exec(clean);
    if (itemMatch && !clean.startsWith('use ')) {
      const [, kind, name] = itemMatch;
      const exported = /^pub(?:\([^)]*\))?\s+/.test(clean);
      const isCommand = kind === 'fn' && pendingTauri;
      if (isCommand) pendingTauri = false;
      const fullName = currentImpl && kind === 'fn' ? `${currentImpl.target}::${name}` : name;
      const documented = docBefore(rawLines, i).length > 0;
      const sig = raw.replace(/\s*\{.*$/, '').trim().slice(0, 160);
      declarations.push({ name: fullName, kind, line: lineNo, exported, documented, ...(isCommand ? { tauriCommand: true } : {}) });
      names.push({ name: fullName, path, line: lineNo, kind, exported, language: 'rust', consumers: [], signature: sig, documented, ...(isCommand ? { tauriCommand: true } : {}) });
      if (isCommand) tauriCommands.push({ name, path, line: lineNo, signature: sig });
      if (kind === 'mod' && clean.endsWith(';')) imports.push(`mod ${name}`);
    } else if (/^[a-z_][a-z0-9_]*!\s*[\(\[{]/.test(clean) && !/^(?:println|eprintln|format|vec|assert|assert_eq|assert_ne|debug_assert|cfg|write|writeln|panic|todo|unimplemented|unreachable|matches|include_str|include_bytes)!/.test(clean)) {
      unknownMacros++;
    }
    if (raw && !raw.startsWith('#[') && !raw.startsWith('///') && !itemMatch) pendingTauri = false;
    for (const ch of clean) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    }
  }
  const bytes = Buffer.byteLength(text, 'utf8'), purpose = purposeHeader(rawLines);
  const exports = declarations.filter((d) => d.exported).map((d) => ({ name: d.name, category: d.kind, line: d.line, consumers: [], signature: names.find((n) => n.name === d.name && n.line === d.line)?.signature ?? 'UNKNOWN', documented: d.documented ?? null }));
  return {
    file: { path, language: 'rust', role: isRustTest(path) ? 'test' : 'source', crate: crateName, purpose: purpose || 'no purpose',
      purposeSource: purpose ? 'header' : 'missing', lines: lineCount(text), bytes, tokens: estimatedTokens(text),
      exports, imports: [...new Set(imports)], importers: [], tests: { direct: [], transitive: [] },
      declarations, ...(unknownMacros ? { unknownMacros } : {}) },
    names, tauriCommands,
  };
}

/** Collects navigation-only Rust crates, files, items and `#[tauri::command]` handlers from a snapshot reader. */
export function collectRust(reader, paths) {
  const cargoPaths = paths.filter((p) => posix.basename(p) === 'Cargo.toml' && !ignored(p)).sort();
  const rsPaths = paths.filter((p) => p.endsWith('.rs') && !ignored(p)).sort();
  if (!cargoPaths.length && !rsPaths.length) return { detected: false, crates: [], files: [], names: [], tauriCommands: [] };
  const texts = reader.read([...cargoPaths, ...rsPaths]);
  const crates = cargoPaths.map((path) => {
    const dir = posix.dirname(path), text = texts.get(path) ?? '';
    return { path, dir, name: parseCrateName(text) ?? posix.basename(dir) };
  }).sort((a, b) => b.dir.length - a.dir.length);
  const files = [], names = [], tauriCommands = [];
  for (const path of rsPaths) {
    const text = texts.get(path);
    if (text === undefined) continue;
    const owner = crates.find((c) => c.dir === '.' || path.startsWith(`${c.dir}/`)) ?? null;
    const scanned = scanRustFile(path, text, owner?.name ?? null);
    files.push(scanned.file);
    names.push(...scanned.names);
    tauriCommands.push(...scanned.tauriCommands);
  }
  return { detected: files.length > 0 || crates.length > 0, crates: crates.map(({ path, name }) => ({ path, name })), files, names, tauriCommands };
}
