// Workspace root discovery and scaffold template classification kept pure so lib/project.mjs stays compact.
import { posix } from 'node:path';
import { matchesGlob } from './glob.mjs';

const extraRootExcluded = new Set(['scripts', 'config', 'configs', 'examples', 'benchmarks', 'bench', 'calibration', 'fixtures', 'templates']);
const builtInTemplate = /(?:^|\/)(?:stacks|scaffolds)\/[^/]+\/files\//;
const projectMarkers = ['package.json', 'tsconfig.json', 'jsconfig.json'];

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

/** Finds declared sibling package or compiler-project roots alongside `src/`. */
export function siblingPackageRoots(paths, candidates, packageText) {
  const pathSet = new Set(paths), globs = workspaceGlobs(packageText);
  const topFolders = [...new Set(candidates.filter((p) => p.includes('/')).map((p) => p.split('/')[0]))]
    .filter((folder) => folder !== 'src' && folder !== 'electron' && !extraRootExcluded.has(folder));
  const matchesWorkspace = (folder) => globs.some((glob) => glob === folder || glob === `${folder}/*` || matchesGlob(folder, glob));
  return topFolders.filter((folder) => projectMarkers.some((marker) => pathSet.has(`${folder}/${marker}`)) || matchesWorkspace(folder)).sort();
}

/** Returns workspace-relative output folder prefixes matching a candidate directory or file path. */
export function normalizePrefix(folder, target) {
  const clean = target.replace(/^\.\//, '').replace(/\/+$/, '');
  const joined = posix.normalize(folder === '.' ? clean : posix.join(folder, clean)).replace(/\/+$/, '');
  if (!joined || joined === '.' || joined.startsWith('../') || joined === '..') return null;
  return joined;
}
