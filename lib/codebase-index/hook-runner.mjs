// Generates a standalone, bounded hook runner that needs only Node and the installed CLI.
import { limits } from './limits.mjs';

/** The target repository keeps its own runner, so hooks survive a different Code-map install location. */
export function hookRunnerSource(timeoutMs = limits.hookTimeoutMs) {
  return `// Refreshes or loads the index with a time limit and a fail-open result.
import { spawn } from 'node:child_process';
const [command, ...args] = process.argv.slice(2);
let child, timer, settled = false, output = '', bytes = 0, errorText = '';
const finish = (reason) => {
  if (settled) return;
  settled = true;
  clearTimeout(timer);
  process.stdout.write(reason ? 'code-map index hook: ' + reason + '\\n' : output);
  process.exitCode = 0;
};
const stop = () => { try { if (process.platform === 'win32') child.kill('SIGKILL'); else process.kill(-child.pid, 'SIGKILL'); } catch { /* process already ended */ } };
const launch = (words, stage = 'initial') => {
  output = ''; errorText = '';
  child = spawn(command, words, { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  child.stdout.on('data', (data) => { bytes += data.length; if (bytes > ${limits.hookOutputBytes}) { stop(); finish('output limit exceeded'); } else output += data.toString(); });
  child.stderr.on('data', (data) => { if (errorText.length < ${limits.hookErrorBytes}) errorText += data.toString(); });
  child.on('error', (error) => finish(error.code === 'ENOENT' ? 'code-map is not installed' : 'cannot start code-map'));
  child.on('close', (code, signal) => {
    if (settled) return;
    if (stage === 'initial' && code === 1 && args[0] === 'index' && args[1] === 'brief') return launch(['index', ...args.slice(2)], 'refresh');
    if (stage === 'refresh' && code === 0) return launch(args, 'retry');
    finish(code === 0 ? null : 'command failed (' + (signal || code) + ')' + (errorText ? ': ' + errorText.trim().split(/\\r?\\n/)[0] : ''));
  });
};
try {
  timer = setTimeout(() => { stop(); finish('time limit exceeded'); }, ${timeoutMs});
  launch(args);
} catch { finish('cannot start code-map'); }
`;
}
