// Copies compact stored facts and collects the index-only purposes, source sizes and script names.
import { posix } from 'node:path';
import ts from 'typescript';
import { sourceReader, branchesAt } from '../git.mjs';
import { selectRef } from '../build.mjs';
import { descriptionStatus } from '../descriptions.mjs';
import { scriptKind } from '../analyze.mjs';
import { surfaces } from '../api-compare.mjs';
import { estimatedTokens } from './limits.mjs';
import { sourceHeader } from './header.mjs';

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const languageOf = (file) => file.language ?? (/\.[cm]?tsx?$/.test(file.path) ? 'typescript' : 'javascript');

/** Selects the annotated purpose, then a current description, with an explicit missing state. */
export function purposeOf(file, text, description, knownHeader) {
  if (file.language !== 'python') {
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

/** Builds the one name table used by symbol queries, with aliases followed to their declarations. */
export function nameTable(analysis) {
  const surface = surfaces(analysis.api?.files ?? {}), files = new Map(analysis.files.map((file) => [file.path, file]));
  const names = [];
  for (const file of analysis.files.filter((item) => item.language !== 'python' && item.language !== 'shell')) {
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

/** Collects only index facts. Lookups do not depend on retaining the stored analysis. */
export function collectIndex(repository, config, options, stored, inputs, previous = null) {
  const reader = sourceReader(repository, selectRef(repository, config, options)), analysis = stored.data.analysis;
  const files = analysis.files.filter((file) => file.language !== 'shell'), paths = reader.list();
  const read = [...new Set([...files.map((file) => file.path), ...paths.filter((path) => posix.basename(path) === 'package.json'),
    ...(paths.includes(config.descriptions) ? [config.descriptions] : [])])];
  const texts = reader.read(read);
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
  const signatures = analysis.api?.files ?? {}, names = nameTable(analysis);
  const previousFiles = new Map((previous?.files ?? []).map((file) => [file.path, file]));
  const sameReader = previous?.inputs.analyzer.source === inputs.analyzer.source && previous?.inputs.analyzer.typescript === inputs.analyzer.typescript;
  const enriched = files.map((file) => {
    const text = texts.get(file.path) ?? '', bytes = Buffer.byteLength(text);
    const old = previousFiles.get(file.path), reusable = sameReader && old !== undefined && old.contentDigest === file.contentDigest;
    const knownHeader = reusable && old.purposeSource === 'header' ? old.purpose
      : reusable && ['description', 'missing'].includes(old.purposeSource) ? '' : undefined;
    return { ...file, language: languageOf(file),
      ...purposeOf(file, text, descriptions.files?.[file.path], knownHeader), bytes, tokens: estimatedTokens(text),
      exports: file.exports.map((item) => ({ ...item, signature: signatures[file.path]?.find((sig) => sig.name === item.name)?.text ?? 'UNKNOWN',
        documented: signatures[file.path]?.find((sig) => sig.name === item.name)?.documented ?? null })) };
  });
  const entries = [...analysis.entryPoints, ...(analysis.api?.entryPoints.files ?? []).map((item) => ({ path: item.path, reason: item.fields.join(', '), via: item.package }))];
  return { version: 1, updated: new Date().toISOString(), project: stored.data.project, ref: stored.data.ref,
    branches: branchesAt(repository, inputs.sha), analysisId: stored.id, inputs,
    selector: inputs.selector, store: options.store ?? null, files: enriched, names, scripts,
    folders: descriptions.folders ?? {}, entries: [...new Map(entries.map((item) => [item.path, item])).values()],
    orphans: stored.findings.filter((item) => item.ruleId === 'FILE-ORPHANED').map((item) => item.location.path),
    changes: stored.data.changes, historyCommit: inputs.sha, frameworks: analysis.frameworks ?? {},
    schemas: stored.data.schemas, python: analysis.python ?? null,
    tests: analysis.tests?.testFiles?.length ?? 0 };
}
