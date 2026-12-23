// Workspace root discovery and scaffold template classification kept pure so lib/project.mjs stays compact.
import { posix } from 'node:path';
import ts from 'typescript';
import { matchesGlob } from './glob.mjs';

const extraRootExcluded = new Set(['scripts', 'config', 'configs', 'examples', 'benchmarks', 'bench', 'calibration', 'fixtures', 'templates']);
const builtInTemplate = /(?:^|\/)(?:stacks|scaffolds)\/[^/]+\/files\//;
const projectMarkers = ['package.json', 'tsconfig.json', 'jsconfig.json'];
const rootConfigPattern = /^(?:tsconfig|jsconfig)(?:\.[^/]+)?\.json$/;

/** True when `path` is a scaffold or template fragment rather than live application source code. */
export function isScaffoldTemplate(path, config = null) {
  if (builtInTemplate.test(path)) return true;
  if (!Array.isArray(config?.templates)) return false;
  return config.templates.some((pattern) => typeof pattern === 'string' && matchesGlob(path, pattern));
}

/** Parses workspace glob patterns from root package.json when present. */
function workspaceGlobs(packageText) {
  try {
    const manifest = JSON.parse(packageText ?? '{}');
    const list = Array.isArray(manifest?.workspaces) ? manifest.workspaces
      : Array.isArray(manifest?.workspaces?.packages) ? manifest.workspaces.packages : [];
    return list.filter((item) => typeof item === 'string').map((item) => item.replace(/^\.\//, '').replace(/\/+$/, ''));
  } catch { return []; }
}

/** Collects top-level folders referenced by root package.json entry fields or tsconfig/jsconfig files. */
function declaredConfigFolders(packageText, texts, topSet) {
  const found = new Set();
  const add = (value) => {
    if (typeof value !== 'string') return;
    const prefix = normalizePrefix('.', value);
    const seg = prefix?.split('/')[0];
    if (seg && topSet.has(seg)) found.add(seg);
  };
  const walkExports = (value) => {
    if (typeof value === 'string') { add(value); return; }
    if (value && typeof value === 'object') for (const entry of Object.values(value)) walkExports(entry);
  };
  try {
    const manifest = JSON.parse(packageText ?? '{}');
    if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
      add(manifest.main);
      add(manifest.module);
      if (typeof manifest.bin === 'string') add(manifest.bin);
      else if (manifest.bin && typeof manifest.bin === 'object' && !Array.isArray(manifest.bin)) {
        for (const entry of Object.values(manifest.bin)) add(entry);
      }
      walkExports(manifest.exports);
    }
  } catch { /* invalid manifests declare no entry folders */ }
  if (texts) for (const [path, text] of texts) {
    if (!rootConfigPattern.test(path) || typeof text !== 'string') continue;
    const { config: raw, error } = ts.parseConfigFileTextToJson(path, text);
    if (error || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    if (typeof raw.compilerOptions?.rootDir === 'string') add(raw.compilerOptions.rootDir);
    for (const key of ['include', 'files']) if (Array.isArray(raw[key])) {
      for (const entry of raw[key]) {
        if (typeof entry !== 'string') continue;
        const clean = entry.replace(/^\.\//, '').replace(/\/+$/, '');
        const seg = clean.split('/')[0];
        if (seg && !/[*?{]/.test(seg) && topSet.has(seg)) found.add(seg);
      }
    }
    if (Array.isArray(raw.references)) for (const ref of raw.references) {
      if (ref && typeof ref === 'object' && typeof ref.path === 'string') {
        const prefix = normalizePrefix('.', ref.path);
        const seg = prefix?.split('/')[0];
        if (seg && !seg.endsWith('.json') && topSet.has(seg)) found.add(seg);
      }
    }
  }
  return found;
}

/** Finds declared sibling package or compiler-project roots alongside `src/`. */
export function siblingPackageRoots(paths, candidates, packageText, texts = null) {
  const pathSet = new Set(paths), globs = workspaceGlobs(packageText);
  const topFolders = [...new Set(candidates.filter((p) => p.includes('/')).map((p) => p.split('/')[0]))]
    .filter((folder) => folder !== 'src' && folder !== 'electron' && !extraRootExcluded.has(folder));
  const declared = declaredConfigFolders(packageText, texts, new Set(topFolders));
  const matchesWorkspace = (folder) => globs.some((glob) => glob === folder || glob === `${folder}/*` || matchesGlob(folder, glob));
  return topFolders.filter((folder) => projectMarkers.some((marker) => pathSet.has(`${folder}/${marker}`)) || matchesWorkspace(folder) || declared.has(folder)).sort();
}

/** Returns workspace-relative output folder prefixes matching a candidate directory or file path. */
export function normalizePrefix(folder, target) {
  const clean = target.replace(/^\.\//, '').replace(/\/+$/, '');
  const joined = posix.normalize(folder === '.' ? clean : posix.join(folder, clean)).replace(/\/+$/, '');
  if (!joined || joined === '.' || joined.startsWith('../') || joined === '..') return null;
  return joined;
}
