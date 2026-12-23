// Generates a standalone hook runner that needs only Node and the installed CLI. A refresh runs in a detached worker.
import { limits } from './limits.mjs';

/**
 * The target repository keeps its own runner, so hooks survive a different Code-map install location. A refresh
 * (`code-map index` without a command word) starts a detached worker and returns at once, so no agent and no commit waits.
 * The worker holds `refresh.lock` inside the external store index folder (`<store>/indexes/<worktree-hash>`). A refresh
 * request during a running refresh writes `refresh.pending`, and the worker then refreshes again. Other commands, such as
 * the brief, run in the foreground with a time limit.
 */
export function hookRunnerSource(timeoutMs = limits.hookTimeoutMs, refreshMs = limits.refreshTimeoutMs) {
  return `// Loads the index brief in the foreground and refreshes the index in a detached worker, always with a fail-open result.
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
const [command, ...args] = process.argv.slice(2);
const self = fileURLToPath(import.meta.url), repository = dirname(dirname(self));
const flagValue = (words, name) => {
  for (let i = 0; i < words.length; i++) {
    if (words[i] === name && words[i + 1]) return words[i + 1];
    if (words[i].startsWith(name + '=')) return words[i].slice(name.length + 1);
  }
  return null;
};
const storeRoot = resolve(flagValue(args, '--store') ?? process.env.CODE_MAP_STORE ?? (process.env.XDG_CACHE_HOME ? join(process.env.XDG_CACHE_HOME, 'code-map') : join(homedir(), '.cache', 'code-map')));
const repoReal = realpathSync(repository);
const key = createHash('sha256').update(repoReal).digest('hex').slice(0, 24);
const indexesDir = join(storeRoot, 'indexes'), root = join(indexesDir, key);
const lock = join(root, 'refresh.lock'), pending = join(root, 'refresh.pending');
const inside = (base, target) => { const rel = relative(base, target); return !isAbsolute(rel) && rel.split(sep)[0] !== '..'; };
const entry = (path) => { try { return lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
const realDirectory = (path) => { if (!entry(path)) mkdirSync(path, { recursive: true }); return entry(path).isDirectory(); };
const safeRoot = () => {
  if (!realDirectory(storeRoot) || !realDirectory(indexesDir) || !realDirectory(root)) return false;
  const realRoot = realpathSync(root), realStore = realpathSync(storeRoot);
  return inside(realStore, realRoot) && !inside(repoReal, realRoot) && realRoot === join(realStore, 'indexes', key);
};
const create = (path, text = '') => {
  try { const descriptor = openSync(path, 'wx'); if (text) writeSync(descriptor, text); closeSync(descriptor); return true; } catch (error) { if (error.code === 'EEXIST') return false; throw error; }
};
const isRefresh = (words) => words[0] === 'index' && (words.length === 1 || words[1].startsWith('-'));
const startWorker = (words) => {
  try {
    const worker = spawn(process.execPath, [self, command, ...words], { cwd: repository, detached: true, stdio: 'ignore', env: { ...process.env, CODE_MAP_INDEX_WORKER: '1' } });
    worker.on('error', () => {});
    worker.unref();
    return true;
  } catch { return false; }
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
const acquire = () => {
  if (!safeRoot()) return false;
  create(join(root, '.gitignore'), '*\\n');
  for (let attempt = 0; attempt < 2; attempt++) {
    if (create(lock, JSON.stringify({ pid: process.pid, started: Date.now() }))) return true;
    const found = entry(lock);
    if (!found) continue;
    let owner = null;
    if (found.isFile()) try { owner = JSON.parse(readFileSync(lock, 'utf8')); } catch { /* the owner is still writing its lock */ }
    const age = Date.now() - found.mtimeMs;
    if (found.isFile() && age <= ${refreshMs + 60000} && !(owner && Number.isSafeInteger(owner.pid) && !alive(owner.pid))) { create(pending); return false; }
    rmSync(lock, { force: true });
  }
  return false;
};
if (process.env.CODE_MAP_INDEX_WORKER === '1') {
  try {
    if (acquire()) {
      try {
        for (let round = 0; round < ${limits.refreshRounds}; round++) {
          rmSync(pending, { force: true });
          const result = spawnSync(command, args, { cwd: repository, stdio: 'ignore', timeout: ${refreshMs}, killSignal: 'SIGKILL' });
          if (result.status === 0 && !entry(pending)) break;
        }
      } finally { rmSync(lock, { force: true }); }
    }
  } catch { /* a background refresh never reports to the agent */ }
} else if (isRefresh(args)) {
  if (!startWorker(args)) process.stdout.write('code-map index hook: cannot start the background refresh\\n');
  process.exitCode = 0;
} else {
  let child, timer, settled = false, output = '', bytes = 0, errorText = '';
  const finish = (reason) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    process.stdout.write(reason ? 'code-map index hook: ' + reason + '\\n' : output);
    process.exitCode = 0;
  };
  const stop = () => { try { if (process.platform === 'win32') child.kill('SIGKILL'); else process.kill(-child.pid, 'SIGKILL'); } catch { /* process already ended */ } };
  try {
    timer = setTimeout(() => { stop(); finish('time limit exceeded'); }, ${timeoutMs});
    child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    child.stdout.on('data', (data) => { bytes += data.length; if (bytes > ${limits.hookOutputBytes}) { stop(); finish('output limit exceeded'); } else output += data.toString(); });
    child.stderr.on('data', (data) => { if (errorText.length < ${limits.hookErrorBytes}) errorText += data.toString(); });
    child.on('error', (error) => finish(error.code === 'ENOENT' ? 'code-map is not installed' : 'cannot start code-map'));
    child.on('close', (code, signal) => {
      if (settled) return;
      if (code === 1 && args[0] === 'index' && args[1] === 'brief') {
        const started = startWorker(['index', ...args.slice(2)]);
        return finish(started ? 'the index is missing or damaged; a background refresh started. Run code-map index brief --worktree later.'
          : 'the index is missing or damaged, and the background refresh cannot start');
      }
      finish(code === 0 ? null : 'command failed (' + (signal || code) + ')' + (errorText ? ': ' + errorText.trim().split(/\\r?\\n/)[0] : ''));
    });
  } catch { finish('cannot start code-map'); }
}
`;
}
