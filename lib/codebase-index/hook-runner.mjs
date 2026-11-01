// Generates a standalone hook runner that needs only Node and the installed CLI. A refresh runs in a detached worker.
import { limits } from './limits.mjs';

/**
 * The target repository keeps its own runner, so hooks survive a different Code-map install location. A refresh
 * (`code-map index` without a command word) starts a detached worker and returns at once, so no agent and no commit waits.
 * The worker holds `.code-map/index/refresh.lock`. A refresh request during a running refresh writes `refresh.pending`,
 * and the worker then refreshes again. Other commands, such as the brief, run in the foreground with a time limit.
 */
export function hookRunnerSource(timeoutMs = limits.hookTimeoutMs, refreshMs = limits.refreshTimeoutMs) {
  return `// Loads the index brief in the foreground and refreshes the index in a detached worker, always with a fail-open result.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const [command, ...args] = process.argv.slice(2);
const self = fileURLToPath(import.meta.url), repository = dirname(dirname(self)), root = join(repository, '.code-map', 'index');
const lock = join(root, 'refresh.lock'), pending = join(root, 'refresh.pending');
// A repository can commit symbolic links. The worker never writes through one and never writes outside the real repository.
const entry = (path) => { try { return lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
const realDirectory = (path) => { if (!entry(path)) mkdirSync(path); return entry(path).isDirectory(); };
const safeRoot = () => realDirectory(join(repository, '.code-map')) && realDirectory(root) && realpathSync(root) === join(realpathSync(repository), '.code-map', 'index');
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
    // A linked lock is never read: it is removed as stale, and removal deletes only the link.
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
      // A missing or damaged index: build it in the background, so the session starts without waiting for the first build.
      if (code === 1 && args[0] === 'index' && args[1] === 'brief') {
        const started = startWorker(['index', ...args.slice(2)]);
        return finish(started ? 'the index is missing or damaged; a background refresh started. Read .code-map/index/brief.md when it exists, or run code-map index brief later.'
          : 'the index is missing or damaged, and the background refresh cannot start');
      }
      finish(code === 0 ? null : 'command failed (' + (signal || code) + ')' + (errorText ? ': ' + errorText.trim().split(/\\r?\\n/)[0] : ''));
    });
  } catch { finish('cannot start code-map'); }
}
`;
}
