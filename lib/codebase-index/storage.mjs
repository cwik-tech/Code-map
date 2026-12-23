// Publishes complete generations outside the repository under the analysis store and validates each generation before use.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isInside, protectedFolderOf, realPath } from '../inspect.mjs';
import { storeLocation } from '../store.mjs';
import { digest } from './inputs.mjs';
import { limits } from './limits.mjs';

const generationName = /^g-[0-9a-f]{24}$/;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const strings = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');

/** Computes a stable key for one canonical worktree path. */
export const worktreeKey = (repository) => createHash('sha256').update(realPath(repository)).digest('hex').slice(0, 24);

/** Returns the external index folder inside the store, refusing stores inside the repository or its Git folders. */
export function indexRoot(repository, store = undefined) {
  const storeRoot = storeLocation(store).root;
  if (protectedFolderOf(repository, storeRoot) !== null) throw new Error('The index store must be outside the repository and its Git folders.');
  const root = join(storeRoot, 'indexes', worktreeKey(repository));
  if (!isInside(realPath(storeRoot), realPath(root))) throw new Error('The index folder resolves outside the store.');
  return root;
}

function valid(value) {
  return object(value) && value.version === 1 && typeof value.updated === 'string' && typeof value.project === 'string'
    && object(value.inputs) && Array.isArray(value.inputs.content) && value.inputs.content.every((item) => object(item) && typeof item.path === 'string' && typeof item.digest === 'string')
    && object(value.inputs.analyzer) && typeof value.inputs.analyzer.source === 'string' && typeof value.inputs.sha === 'string'
    && object(value.selector) && typeof value.selector.worktree === 'boolean'
    && Array.isArray(value.files) && value.files.every((file) => object(file) && typeof file.path === 'string'
      && typeof file.purpose === 'string' && Number.isFinite(file.bytes) && Number.isFinite(file.lines)
      && Array.isArray(file.exports) && file.exports.every((exp) => object(exp) && typeof exp.name === 'string' && strings(exp.consumers))
      && Array.isArray(file.imports) && strings(file.importers) && object(file.tests) && strings(file.tests.direct) && strings(file.tests.transitive))
    && ['names', 'entries', 'scripts', 'orphans'].every((key) => Array.isArray(value[key]))
    && object(value.frameworks) && object(value.folders);
}

/** Reads all facts into memory from one complete generation. A removed generation is retried from the current pointer. */
export function readIndex(repository, store = undefined) {
  const root = indexRoot(repository, store);
  for (let attempt = 0; attempt < limits.readAttempts; attempt++) {
    try {
      const id = readlinkSync(join(root, 'current'));
      if (!/^generations\/g-[0-9a-f]{24}$/.test(id)) return null;
      const folder = join(root, id), manifest = JSON.parse(readFileSync(join(folder, 'manifest.json'), 'utf8'));
      if (!object(manifest) || !object(manifest.files) || !Object.hasOwn(manifest.files, 'index.json') || !Object.hasOwn(manifest.files, 'brief.md')) return null;
      let data;
      for (const [path, hash] of Object.entries(manifest.files)) {
        if (path !== 'index.json' && path !== 'brief.md' && !/^folders\/[0-9a-f]{64}\.md$/.test(path)) return null;
        const full = join(folder, path);
        if (!lstatSync(full).isFile()) return null;
        const bytes = readFileSync(full);
        if (typeof hash !== 'string' || digest(bytes) !== hash) return null;
        if (path === 'index.json') data = JSON.parse(bytes.toString('utf8'));
      }
      return valid(data) ? data : null;
    } catch (error) {
      if (error.code !== 'ENOENT') return null;
    }
  }
  return null;
}

/** Writes the brief, folder details and lookup facts before one atomic generation switch. */
export function publishIndex(repository, index, brief, folders, store = undefined) {
  const root = indexRoot(repository, store), generations = join(root, 'generations');
  mkdirSync(generations, { recursive: true });
  for (const folder of [generations, join(root, '.gitignore')]) {
    if (!isInside(realPath(root), realPath(folder))) throw new Error('An index path resolves outside its folder.');
  }
  writeFileSync(join(root, '.gitignore'), '*\n');
  const id = `g-${randomBytes(12).toString('hex')}`, staging = join(generations, `${id}.tmp`), target = join(generations, id);
  mkdirSync(join(staging, 'folders'), { recursive: true });
  try {
    const files = { 'index.json': JSON.stringify(index), 'brief.md': brief,
      ...Object.fromEntries(folders.map(([path, text]) => [`folders/${digest(path)}.md`, text])) };
    const hashes = {};
    for (const [path, text] of Object.entries(files)) { writeFileSync(join(staging, path), text); hashes[path] = digest(text); }
    writeFileSync(join(staging, 'manifest.json'), JSON.stringify({ files: hashes }));
    renameSync(staging, target);
    for (const [name, destination] of [['brief.md', 'current/brief.md'], ['folders', 'current/folders']]) {
      const full = join(root, name);
      try { symlinkSync(destination, full); } catch (error) {
        if (error.code !== 'EEXIST' || !lstatSync(full).isSymbolicLink() || readlinkSync(full) !== destination) throw error;
      }
    }
    const pointer = join(root, `${id}.pointer`);
    symlinkSync(`generations/${id}`, pointer);
    renameSync(pointer, join(root, 'current'));
    // Only a published generation can be removed. An overlapping writer has not published its marker yet.
    writeFileSync(join(target, 'published'), '');
    for (const old of readdirSync(generations)) {
      if (!generationName.test(old) || old === id || !existsSync(join(generations, old, 'published'))) continue;
      if (readlinkSync(join(root, 'current')) === `generations/${old}`) continue;
      rmSync(join(generations, old), { recursive: true, force: true });
    }
  } finally { rmSync(staging, { recursive: true, force: true }); }
}
