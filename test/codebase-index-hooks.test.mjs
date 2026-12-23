// Checks idempotent hook installation, repository boundaries and fail-open execution.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, symlinkSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fixture, cli } from './codebase-index-fixtures.mjs';
import { hookRunnerSource } from '../lib/codebase-index/hook-runner.mjs';
import { agentsBlock } from '../lib/codebase-index/agents-block.mjs';
import { mergeAgents } from '../lib/codebase-index/hooks.mjs';
import { indexRoot } from '../lib/codebase-index/storage.mjs';
import { createHash } from 'node:crypto';

test('AC11 hooks preserve settings, existing hooks and text outside the exact AGENTS block', (t) => {
  const f = fixture(t, { 'AGENTS.md': '# Existing rules\n', '.claude/settings.json': '{"permissions":{"allow":["Read"]},"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo existing"}]}]}}' });
  f.put('.git/hooks/pre-commit', '#!/bin/sh\nexit 7\n');
  const first = f.run('hooks', '--worktree');
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /existing pre-commit/);
  assert.equal(readFileSync(join(f.repo, '.git/hooks/pre-commit'), 'utf8'), '#!/bin/sh\nexit 7\n');
  const agents = readFileSync(join(f.repo, 'AGENTS.md'), 'utf8');
  assert.ok(agents.startsWith('# Existing rules\n'));
  assert.match(agents, /<!-- code-map:index:start -->/);
  const before = ['AGENTS.md', '.claude/settings.json', '.codex/hooks.json', '.code-map/index-hook.mjs'].map((path) => readFileSync(join(f.repo, path), 'utf8'));
  assert.equal(f.run('hooks', '--worktree').status, 0);
  assert.deepEqual(['AGENTS.md', '.claude/settings.json', '.codex/hooks.json', '.code-map/index-hook.mjs'].map((path) => readFileSync(join(f.repo, path), 'utf8')), before);
  const settings = JSON.parse(before[1]);
  assert.deepEqual(settings.permissions, { allow: ['Read'] });
  assert.equal(settings.hooks.Stop[0].hooks[0].command, 'echo existing');
  assert.equal(settings.hooks.Stop.length, 2);
});

test('AC11 external hooks folders and symlinked settings are printed without outside writes', (t) => {
  const f = fixture(t);
  f.git('config', 'core.hooksPath', join(f.home, 'external-hooks'));
  symlinkSync(f.home, join(f.repo, '.claude'));
  const result = f.run('hooks', '--worktree');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /outside.*print|print.*outside/i);
  assert.equal(existsSync(join(f.home, 'external-hooks/pre-commit')), false);
  assert.equal(existsSync(join(f.home, 'settings.json')), false);
});

test('AC11 installed hook exits zero with one reason when the tool fails or times out', (t) => {
  const f = fixture(t);
  assert.equal(f.run('hooks', '--worktree').status, 0);
  f.put('fake-tool', '#!/bin/sh\nexit 9\n'); chmodSync(join(f.repo, 'fake-tool'), 0o755);
  const result = spawnSync(process.execPath, [join(f.repo, '.code-map/index-hook.mjs'), join(f.repo, 'fake-tool')], { cwd: f.repo, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /code-map index hook:.*9/);
});

test('AC11 a timed-out hook kills its process and returns one reason with exit zero', (t) => {
  const f = fixture(t);
  f.put('runner.mjs', hookRunnerSource(40));
  const result = spawnSync(process.execPath, [join(f.repo, 'runner.mjs'), process.execPath, '-e', 'setInterval(() => {}, 1000)'], { cwd: f.repo, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'code-map index hook: time limit exceeded\n');
});

/** Runs the installed hook runner with the test CLI first on PATH. */
function hook(f, ...words) {
  if (!existsSync(join(f.home, 'bin/code-map'))) { mkdirSync(join(f.home, 'bin'), { recursive: true }); symlinkSync(cli, join(f.home, 'bin/code-map')); }
  return spawnSync(process.execPath, [join(f.repo, '.code-map/index-hook.mjs'), 'code-map', 'index', ...words, '--worktree', '--store', f.store],
    { cwd: f.repo, encoding: 'utf8', timeout: 10000, env: { ...process.env, PATH: `${join(f.home, 'bin')}${delimiter}${process.env.PATH}` } });
}

/** Waits until the background worker has released its lock and the index is current, so the test folder can be removed. */
async function settled(f, limitMs = 120000) {
  const lock = join(indexRoot(f.repo, f.store), 'refresh.lock'), end = Date.now() + limitMs;
  while (Date.now() < end) {
    if (!existsSync(lock) && f.run('check', '--worktree').status === 0) return true;
    await new Promise((done) => setTimeout(done, 250));
  }
  return false;
}

test('AC11 a session-start hook starts a background build for a missing index and returns at once', async (t) => {
  const f = fixture(t);
  assert.equal(f.run('hooks', '--worktree').status, 0);
  const result = hook(f, 'brief');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^code-map index hook: the index is missing or damaged; a background refresh started/);
  assert.equal(await settled(f), true);
  assert.match(hook(f, 'brief').stdout, /^Code-map index, brief/);
});

test('AC11 a refresh hook returns at once and its worker leaves a current index and no lock', async (t) => {
  const f = fixture(t);
  assert.equal(f.run('hooks', '--worktree').status, 0);
  const started = Date.now(), result = hook(f);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.ok(Date.now() - started < 5000, 'the hook must not wait for the refresh');
  assert.equal(await settled(f), true);
  assert.equal(existsSync(join(indexRoot(f.repo, f.store), 'refresh.pending')), false);
  assert.doesNotMatch(f.git('status', '--short', '--untracked-files=all'), /\.code-map\/index\//);
});

test('AC11 a refresh during a running refresh marks one more refresh and starts no second worker', async (t) => {
  const f = fixture(t);
  assert.equal(f.run('hooks', '--worktree').status, 0);
  const root = indexRoot(f.repo, f.store), lock = join(root, 'refresh.lock');
  mkdirSync(root, { recursive: true });
  writeFileSync(lock, JSON.stringify({ pid: process.pid, started: Date.now() }));
  assert.equal(hook(f).status, 0);
  const pending = join(root, 'refresh.pending'), end = Date.now() + 10000;
  while (!existsSync(pending) && Date.now() < end) await new Promise((done) => setTimeout(done, 100));
  assert.equal(existsSync(pending), true);
  assert.deepEqual(JSON.parse(readFileSync(lock, 'utf8')).pid, process.pid);
  rmSync(lock); rmSync(pending);
  assert.equal(hook(f).status, 0);
  assert.equal(await settled(f), true);
});

test('AC11 the refresh worker never writes through a linked index folder or a linked marker', async (t) => {
  const f = fixture(t);
  assert.equal(f.run('hooks', '--worktree').status, 0);
  const root = indexRoot(f.repo, f.store), outside = join(f.home, 'outside');
  mkdirSync(outside);
  mkdirSync(join(f.store, 'indexes'), { recursive: true });
  symlinkSync(outside, root);
  assert.equal(hook(f).status, 0);
  await new Promise((done) => setTimeout(done, 3000));
  assert.deepEqual(readdirSync(outside), []);
  rmSync(root);
  mkdirSync(root, { recursive: true });
  const secret = join(f.home, 'secret.txt');
  writeFileSync(secret, 'keep');
  writeFileSync(join(root, 'refresh.lock'), JSON.stringify({ pid: process.pid, started: Date.now() }));
  symlinkSync(secret, join(root, 'refresh.pending'));
  symlinkSync(join(f.home, 'created-outside'), join(root, '.gitignore'));
  assert.equal(hook(f).status, 0);
  await new Promise((done) => setTimeout(done, 3000));
  assert.equal(readFileSync(secret, 'utf8'), 'keep');
  assert.equal(existsSync(join(f.home, 'created-outside')), false);
});

test('AC11 AGENTS text is byte-for-byte equal to the approved block and preserves both surrounding parts', () => {
  assert.equal(createHash('sha256').update(agentsBlock).digest('hex'), 'c8b291468501f1350da96b88c1620e2d3ab037fdc02c9373d4d995f40365749e');
  const text = '# Prefix\n<!-- code-map:index:start -->\nold rule\n<!-- code-map:index:end -->\n# Suffix\n';
  assert.equal(mergeAgents(text), '# Prefix\n' + agentsBlock + '\n# Suffix\n');
});

test('AC11 marker examples inside longer lines do not count as block markers', () => {
  const text = '# Rules\nExample: <!-- code-map:index:start -->\nExample: <!-- code-map:index:end -->\n';
  assert.equal(mergeAgents(text), text + '\n' + agentsBlock + '\n');
});

test('AC11 full marker lines permit surrounding spaces and a trailing carriage return', () => {
  const text = '# Prefix\r\n   <!-- code-map:index:start -->  \r\nold rule\r\n  <!-- code-map:index:end -->   \r\n# Suffix\r\n';
  assert.equal(mergeAgents(text), '# Prefix\r\n' + agentsBlock + '\n# Suffix\r\n');
});

const appendCases = [
  ['no final newline', '# Rules', '# Rules\n\n'],
  ['one final newline', '# Rules\n', '# Rules\n\n'],
  ['an existing blank final line', '# Rules\n\n', '# Rules\n\n'],
  ['an existing blank final line with spaces', '# Rules\n  \r\n', '# Rules\n  \r\n'],
  ['an empty file', '', ''],
];
for (const [name, text, prefix] of appendCases) test(`AC11 first append preserves ${name} and supplies one blank separator`, () => {
  assert.equal(mergeAgents(text), prefix + agentsBlock + '\n');
});

const invalidCases = [
  ['a missing end marker', '<!-- code-map:index:start -->\n'],
  ['a missing start marker', '<!-- code-map:index:end -->\n'],
  ['a repeated start marker', '<!-- code-map:index:start -->\n<!-- code-map:index:start -->\n<!-- code-map:index:end -->\n'],
  ['a repeated end marker', '<!-- code-map:index:start -->\n<!-- code-map:index:end -->\n<!-- code-map:index:end -->\n'],
  ['out-of-order markers', '<!-- code-map:index:end -->\n<!-- code-map:index:start -->\n'],
  ['an inline start example with a real end', 'Example: <!-- code-map:index:start -->\n<!-- code-map:index:end -->\n'],
];
for (const [name, text] of invalidCases) test(`AC11 ${name} gives an error without changing AGENTS.md`, (t) => {
  const f = fixture(t, { 'AGENTS.md': text });
  const result = f.run('hooks', '--worktree');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /markers/);
  assert.equal(readFileSync(join(f.repo, 'AGENTS.md'), 'utf8'), text);
  assert.equal(existsSync(join(f.repo, '.code-map/index-hook.mjs')), false);
});
