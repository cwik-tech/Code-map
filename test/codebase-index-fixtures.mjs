// Builds isolated Git repositories and private stores for codebase index tests.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The CLI path keeps spaces intact. */
export const cli = fileURLToPath(new URL('../bin/code-map.mjs', import.meta.url));

/** Creates a repository, a store and helpers that never use the user's cache. */
export function fixture(t, files = {}) {
  const home = mkdtempSync(join(tmpdir(), 'code-map index ')), repo = join(home, 'repo'), store = join(home, 'store');
  mkdirSync(repo);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const put = (path, text) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Index Test');
  put('package.json', JSON.stringify({ name: 'index-fixture', type: 'module', scripts: { test: 'node --test', build: 'tsc' } }));
  put('src/run.ts', '// Runs the task.\n/** Runs one task. */\nexport function run(value: number) { return value + 1; }\n');
  for (const [path, text] of Object.entries(files)) put(path, text);
  git('add', '.'); git('commit', '-m', 'fixture');
  const run = (...args) => spawnSync(process.execPath, [cli, 'index', ...args, '--store', store], { cwd: repo, encoding: 'utf8', timeout: 120000 });
  const runEnv = (env, ...args) => spawnSync(process.execPath, [cli, 'index', ...args, '--store', store], { cwd: repo, encoding: 'utf8', timeout: 120000, env: { ...process.env, ...env } });
  return { home, repo, store, put, git, run, runEnv };
}
