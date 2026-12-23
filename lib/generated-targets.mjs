// Detects snapshot-declared generated/build output directories (Prisma, package dist*, tsconfig outDir) without reading live disk.
import { posix } from 'node:path';

const buildFolderSegment = /^(?:dist(?:-[A-Za-z0-9_.-]+)?|build(?:-[A-Za-z0-9_.-]+)?|out|generated|__generated__)$/;
const entryFields = ['exports', 'main', 'module', 'types', 'typings'];
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const collectStrings = (value, depth = 0) => depth > 12 ? [] : typeof value === 'string' ? [value]
  : Array.isArray(value) ? value.flatMap((item) => collectStrings(item, depth + 1))
  : isRecord(value) ? Object.values(value).flatMap((item) => collectStrings(item, depth + 1)) : [];

function normalizeOutput(baseDir, rawTarget) {
  if (typeof rawTarget !== 'string' || !rawTarget.trim() || rawTarget.startsWith('/') || /^[A-Za-z]:/.test(rawTarget)) return null;
  const resolved = posix.normalize(baseDir === '.' ? rawTarget : posix.join(baseDir, rawTarget)).replace(/\/+$/, '');
  if (!resolved || resolved === '.' || resolved.startsWith('../') || resolved === '..') return null;
  return resolved;
}

/** Extracts build-folder prefix of a package entry path, e.g. `./dist-types/index.d.ts` -> `dist-types`. */
function buildPrefixOf(baseDir, target) {
  const full = normalizeOutput(baseDir, target);
  if (!full) return null;
  const segments = full.split('/');
  const index = segments.findIndex((seg) => buildFolderSegment.test(seg));
  return index >= 0 ? segments.slice(0, index + 1).join('/') : null;
}

/** Collects declared generated/build output directory prefixes from snapshot texts and tsconfig metadata. */
export function detectGeneratedTargets(texts, aliasInfo = null) {
  const prefixes = new Set();
  for (const [path, text] of texts) {
    if (path.split('/').includes('node_modules')) continue;
    const dir = posix.dirname(path);
    if (path.endsWith('.prisma')) {
      const schema = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
      for (const block of schema.matchAll(/^\s*generator\s+[A-Za-z_][A-Za-z0-9_]*\s*\{([^}]*)\}/gm)) {
        const out = /\boutput\s*=\s*["']([^"']+)["']/.exec(block[1]);
        const prefix = out ? normalizeOutput(dir, out[1]) : null;
        if (prefix) prefixes.add(prefix);
      }
    } else if (posix.basename(path) === 'package.json') {
      let manifest;
      try { manifest = JSON.parse(text); } catch { continue; }
      if (!isRecord(manifest)) continue;
      for (const field of entryFields) for (const target of collectStrings(manifest[field])) {
        const prefix = buildPrefixOf(dir, target);
        if (prefix) prefixes.add(prefix);
      }
    }
  }
  for (const project of aliasInfo?.projects ?? []) {
    const outDir = project.options?.outDir;
    if (typeof outDir !== 'string' || !outDir) continue;
    const rel = outDir.startsWith('/') ? posix.relative('/', outDir) : normalizeOutput(project.directory.replace(/^\//, '') || '.', outDir);
    if (rel && !rel.startsWith('..') && rel !== '.') prefixes.add(rel.replace(/\/+$/, ''));
  }
  return [...prefixes].sort();
}

function matchesPrefix(candidate, prefixes) {
  const clean = candidate.replace(/\/+$/, '');
  return prefixes.find((prefix) => clean === prefix || clean.startsWith(`${prefix}/`)) ?? null;
}

function aliasCandidates(fromPath, specifier, aliasInfo) {
  const candidates = [];
  const source = posix.resolve('/', fromPath);
  const project = aliasInfo?.projects?.find((item) => item.files?.has(source))
    ?? aliasInfo?.projects?.find((item) => /\/(?:tsconfig|jsconfig)\.json$/.test(item.path)
      && (item.directory === '/' || source.startsWith(item.directory + '/')));
  const paths = project?.options?.paths;
  if (paths && typeof paths === 'object') {
    const base = (project.options.pathsBasePath ?? project.options.baseUrl ?? project.directory).replace(/^\//, '') || '.';
    for (const [pattern, targets] of Object.entries(paths)) {
      const star = pattern.indexOf('*');
      if (star < 0 ? specifier !== pattern : !(specifier.startsWith(pattern.slice(0, star)) && specifier.endsWith(pattern.slice(star + 1)))) continue;
      const mid = star < 0 ? '' : specifier.slice(star, specifier.length - (pattern.length - star - 1));
      for (const target of Array.isArray(targets) ? targets : []) {
        const candidate = normalizeOutput(base, target.replace('*', mid));
        if (candidate) candidates.push(candidate);
      }
    }
  }
  return candidates;
}

/** Returns the declared generated prefix when an unresolved import targets a codegen/build output folder, else null. */
export function generatedTargetOf(fromPath, specifier, prefixes, aliasInfo = null) {
  if (!prefixes?.length || typeof specifier !== 'string') return null;
  if (specifier.startsWith('.')) {
    const candidate = normalizeOutput(posix.dirname(fromPath), specifier);
    return candidate ? matchesPrefix(candidate, prefixes) : null;
  }
  for (const candidate of aliasCandidates(fromPath, specifier, aliasInfo)) {
    const hit = matchesPrefix(candidate, prefixes);
    if (hit) return hit;
  }
  return null;
}

/** Tags unresolved edges targeting snapshot-declared generated/build outputs and returns summary counts. */
export function markGeneratedEdges(files, prefixes, aliasInfo) {
  let count = 0;
  for (const file of files) for (const edge of file.edges ?? []) {
    if (edge.target !== null || typeof edge.specifier !== 'string') continue;
    const prefix = generatedTargetOf(file.path, edge.specifier, prefixes, aliasInfo);
    if (!prefix) continue;
    edge.generatedTarget = prefix;
    edge.unresolvedLocal = false;
    count++;
  }
  return { count, prefixes };
}
