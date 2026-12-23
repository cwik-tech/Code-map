// Copies compact stored facts and collects the index-only purposes, source sizes and script names.
import { posix } from 'node:path';
import ts from 'typescript';
import { sourceReader, branchesAt } from '../git.mjs';
import { selectRef } from '../build.mjs';
import { descriptionStatus } from '../descriptions.mjs';
import { scriptKind } from '../analyze.mjs';
import { surfaces } from '../api-compare.mjs';
import { lineCount } from '../git.mjs';
import { collectRust } from '../rust/collect.mjs';
import { collectTauri } from '../rust/tauri.mjs';
import { buildCallersIndex } from './callers.mjs';
import { estimatedTokens } from './limits.mjs';
import { sourceHeader } from './header.mjs';
import { htmlScripts } from '../html-scripts.mjs';

export { htmlScripts };

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const languageOf = (file) => file.language ?? (/\.[cm]?tsx?$/.test(file.path) ? 'typescript' : 'javascript');

/** Formats a Python API signature record as readable Python syntax instead of raw JSON. */
function pythonSigText(name, sig) {
  const shape = sig?.python;
  if (!shape) return sig?.text ?? 'UNKNOWN';
  if (sig.kind === 'class') return `class ${name}${shape.bases?.length ? `(${shape.bases.join(', ')})` : ''}`;
  const fn = shape.signatures?.[0];
  if (!fn) return `${name}: ${shape.annotation ?? sig.kind ?? 'value'}`;
  const params = (fn.parameters ?? []).map((p) => `${p.kind === 'var-positional' ? '*' : p.kind === 'var-keyword' ? '**' : ''}${p.name}${p.annotation ? `: ${p.annotation}` : ''}${p.default?.exists ? ' = ...' : ''}`).join(', ');
  return `${fn.async ? 'async ' : ''}def ${name}(${params})${fn.returns ? ` -> ${fn.returns}` : ''}`;
}

/** Selects the annotated purpose, then a current description, with an explicit missing state. */
export function purposeOf(file, text, description, knownHeader) {
  if (file.language === 'shell') {
    const header = (knownHeader ?? file.header ?? '').replace(/\s+/g, ' ').trim();
    if (header) return { purpose: header, purposeSource: 'header' };
  } else if (file.language !== 'python') {
    const header = knownHeader ?? sourceHeader(ts.createSourceFile(file.path, text, ts.ScriptTarget.Latest, true, scriptKind(file.path))).replace(/\s+/g, ' ');
    if (header) return { purpose: header, purposeSource: 'header' };
  }
  if (typeof description === 'string') description = { summary: description };
  const facts = { exports: file.exports.map((item) => item.name) };
  if (record(description) && typeof description.summary === 'string' && descriptionStatus(description, facts) === 'current') {
    return { purpose: description.summary, purposeSource: 'description' };
  }
  return { purpose: 'no purpose', purposeSource: 'missing' };
}

/** Builds the one name table used by symbol queries across TS/JS, Python and Shell, with aliases followed to declarations. */
export function nameTable(analysis) {
  const surface = surfaces(analysis.api?.files ?? {}), files = new Map(analysis.files.map((file) => [file.path, file]));
  const names = [];
  for (const file of analysis.files) {
    if (file.language === 'shell') {
      const addShell = (list, prefix = '') => {
        for (const item of list ?? []) {
          const full = prefix ? `${prefix}.${item.name}` : item.name;
          if (item.kind !== 'script') names.push({ name: full, path: file.path, line: item.start, end: item.end, kind: item.kind,
            exported: file.importers.length > 0, language: 'shell', consumers: [...file.importers].sort(), signature: `${item.name}()`, documented: null });
          if (item.children?.length) addShell(item.children, full);
        }
      };
      addShell(file.declarations);
      continue;
    }
    if (file.language === 'python') {
      const exported = new Set(file.exports.map((item) => item.name));
      for (const exp of file.exports) {
        const sig = analysis.api?.files?.[file.path]?.find((item) => item.name === exp.name);
        const consumers = new Set(exp.consumers ?? []);
        for (const edge of analysis.api?.testImports ?? []) if (edge.target === file.path && (edge.names.includes(exp.name) || edge.names.includes('*'))) consumers.add(edge.source);
        names.push({ name: exp.name, path: file.path, line: exp.line ?? null, kind: sig?.kind ?? exp.category, signature: pythonSigText(exp.name, sig),
          exported: true, language: 'python', consumers: [...consumers].sort(), documented: sig?.documented ?? null });
      }
      const addPy = (list, prefix = '') => {
        for (const item of list ?? []) {
          const full = prefix ? `${prefix}.${item.name}` : item.name;
          if (!prefix && exported.has(item.name)) { if (item.children?.length) addPy(item.children, full); continue; }
          names.push({ name: full, path: file.path, line: item.start, end: item.end, kind: item.kind, exported: false, language: 'python' });
          if (item.children?.length) addPy(item.children, full);
        }
      };
      addPy(file.declarations);
      continue;
    }
    for (const [name, api] of surface(file.path)) {
      const origin = files.get(api.declaredIn), declaredName = api.declaredName ?? name;
      const exp = origin?.exports.find((item) => item.name === declaredName);
      const declaration = origin?.declarations.find((item) => item.name === declaredName);
      const consumers = new Set(exp?.consumers ?? []);
      for (const edge of analysis.api?.testImports ?? []) if (edge.target === file.path && (edge.names.includes(name) || edge.names.includes('*'))) consumers.add(edge.source);
      for (const user of analysis.files) for (const edge of user.imports) if (edge.target === file.path
        && [...edge.valueNames, ...edge.typeNames].some((item) => item === name || item === '*')) consumers.add(user.path);
      names.push({ name, path: file.path, declaredIn: api.declaredIn, declaredName, line: exp?.line ?? declaration?.start ?? null,
        ...(api.kind === 'unknown' || api.from?.target === null ? { declarationState: 'UNKNOWN' } : {}),
        kind: api.kind, signature: api.text, exported: true, language: languageOf(file),
        consumers: [...consumers].sort(), documented: api.documented ?? null });
    }
    for (const item of file.declarations) if (!surface(file.path).has(item.name)) names.push({ name: item.name, path: file.path, line: item.start,
      end: item.end, kind: item.kind, exported: false, language: languageOf(file) });
  }
  return names;
}

const entryRank = { 'electron-main': 0, 'electron-preload': 1, 'html-script': 2, 'package-script': 3 };
const testPath = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec|e2e)\.[cm]?[jt]sx?$/;

/** The start files of the app, best reason first: Electron roles, HTML scripts, package scripts, then the rest. Files that only tests start are left out. */
export function appEntries(analysis, html, known) {
  const tests = new Set((analysis.tests?.testFiles ?? []).map((item) => typeof item === 'string' ? item : item.path));
  const candidates = [...(analysis.frameworks?.electron?.entries ?? []).map((item) => ({ path: item.path, via: 'electron', reason: `electron-${item.role}` })), ...html,
    ...(analysis.entryPoints ?? []), ...(analysis.api?.entryPoints.files ?? []).map((item) => ({ path: item.path, reason: item.fields.join(', '), via: item.package }))]
    .filter((item) => known.has(item.path) && !(typeof item.via === 'string' && (tests.has(item.via) || testPath.test(item.via))));
  const rank = (item) => entryRank[item.reason] ?? 4, best = new Map();
  for (const item of candidates.sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path))) if (!best.has(item.path)) best.set(item.path, item);
  return [...best.values()];
}

/** Collects only index facts. Lookups do not depend on retaining the stored analysis. */
export function collectIndex(repository, config, options, stored, inputs, previous = null) {
  const reader = sourceReader(repository, selectRef(repository, config, options)), analysis = stored.data.analysis;
  const files = analysis.files, paths = reader.list();
  const rust = collectRust(reader, paths);
  const testEntries = analysis.tests?.testFiles ?? [];
  const read = [...new Set([...files.map((file) => file.path), ...testEntries.map((item) => item.path),
    ...paths.filter((path) => posix.basename(path) === 'package.json' || /\.html?$/.test(path) || path.endsWith('.rs')),
    ...(paths.includes(config.descriptions) ? [config.descriptions] : [])])];
  const texts = reader.read(read);
  const tauri = collectTauri(rust, texts, paths);
  let descriptions = {};
  if (texts.has(config.descriptions)) {
    const parsed = JSON.parse(texts.get(config.descriptions));
    if (!record(parsed)) throw new Error('The descriptions file must hold an object.');
    descriptions = parsed;
  }
  const scripts = [];
  for (const [path, text] of texts) if (posix.basename(path) === 'package.json') {
    let value;
    try { value = JSON.parse(text); } catch { continue; }
    if (record(value) && record(value.scripts)) for (const name of Object.keys(value.scripts).sort()) scripts.push({ path, name });
  }
  const signatures = analysis.api?.files ?? {};
  const names = [...nameTable(analysis), ...rust.names];
  const previousFiles = new Map((previous?.files ?? []).map((file) => [file.path, file]));
  const sameReader = previous?.inputs.analyzer.source === inputs.analyzer.source && previous?.inputs.analyzer.typescript === inputs.analyzer.typescript;
  const enriched = files.map((file) => {
    const text = texts.get(file.path) ?? '', bytes = Buffer.byteLength(text);
    const old = previousFiles.get(file.path), reusable = sameReader && old !== undefined && old.contentDigest === file.contentDigest;
    const knownHeader = reusable && old.purposeSource === 'header' ? old.purpose
      : reusable && ['description', 'missing'].includes(old.purposeSource) ? '' : undefined;
    return { ...file, language: languageOf(file),
      ...purposeOf(file, text, descriptions.files?.[file.path], knownHeader), bytes, tokens: estimatedTokens(text),
      exports: file.exports.map((item) => {
        const sig = signatures[file.path]?.find((s) => s.name === item.name);
        return { ...item, category: file.language === 'python' ? (sig?.kind ?? item.category) : item.category,
          signature: file.language === 'python' ? pythonSigText(item.name, sig) : (sig?.text ?? 'UNKNOWN'),
          documented: sig?.documented ?? null };
      }) };
  });
  const terraform = analysis.terraform?.files ?? [];
  const callersByPath = new Map(terraform.map((file) => [file.path, []]));
  for (const file of terraform) for (const target of file.imports) callersByPath.get(target).push(file.path);
  for (const { path, lines, bytes, symbols, imports } of terraform) {
    for (const symbol of symbols) names.push({ ...symbol, path, language: 'terraform', exported: false });
    enriched.push({ path, language: 'terraform', purpose: 'Terraform configuration', lines, bytes, tokens: Math.ceil(bytes / 4),
      exports: symbols.map(({ name, line, kind }) => ({ name, line, category: kind, consumers: [], signature: name, documented: null })),
      imports: imports.map((target) => ({ target })), importers: callersByPath.get(path),
      tests: { direct: [], transitive: [] }, commits: 0, coChanges: [] });
  }
  const testFiles = testEntries.map((item) => {
    const text = texts.get(item.path) ?? '', bytes = Buffer.byteLength(text);
    return { path: item.path, language: item.language ?? languageOf(item), role: item.kind === 'helper' ? 'helper' : 'test',
      framework: item.framework, kind: item.kind, cases: item.cases?.length ?? 0, lines: lineCount(text), bytes, tokens: estimatedTokens(text) };
  });
  const templates = (stored.data.templateFiles ?? []).map((path) => ({ path, role: 'template' }));
  const known = new Set(files.map((file) => file.path)), entries = appEntries(analysis, htmlScripts(texts, known), known);
  const callers = buildCallersIndex(analysis, rust);
  const languages = [...new Set([...enriched.map((file) => file.language), ...rust.files.map(() => 'rust')])].sort();
  const coverage = { languages, roots: stored.data.roots ?? [], sourceFiles: enriched.length, testFiles: testFiles.length, rustFiles: rust.files.length, templates: templates.length };
  return { version: 1, updated: new Date().toISOString(), project: stored.data.project, ref: stored.data.ref,
    branches: branchesAt(repository, inputs.sha), analysisId: stored.id, inputs,
    selector: inputs.selector, store: options.store ?? null, files: enriched, testFiles, templates, names, callers, scripts,
    folders: descriptions.folders ?? {}, entries,
    // A file that the index knows as an entry point, for example from an HTML script, is not an orphan in the index.
    orphans: stored.findings.filter((item) => item.ruleId === 'FILE-ORPHANED' && !entries.some((entry) => entry.path === item.location.path)).map((item) => item.location.path),
    changes: stored.data.changes, historyCommit: inputs.sha, frameworks: analysis.frameworks ?? {},
    schemas: stored.data.schemas, python: analysis.python ?? null, rust, tauri, coverage,
    tests: testEntries.length };
}
