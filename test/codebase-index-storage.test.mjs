// Checks concurrent generation switches and integrity without using the user's analysis store.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, readlinkSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, cli } from './codebase-index-fixtures.mjs';
import { indexRoot } from '../lib/codebase-index/storage.mjs';

function refresh(f) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'index', '--worktree', '--store', f.store], { cwd: f.repo });
    let error = '';
    child.stderr.on('data', (part) => { error += part; });
    child.stdout.resume();
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, error }));
  });
}

test('AC16 concurrent refreshes publish complete generations and later refreshes prune old generations', async (t) => {
  const f = fixture(t);
  const results = await Promise.all([refresh(f), refresh(f)]);
  assert.deepEqual(results.map((result) => result.status), [0, 0], JSON.stringify(results));
  assert.equal(f.run('check', '--worktree').status, 0);
  const root = indexRoot(f.repo, f.store);
  assert.match(readFileSync(join(root, 'brief.md'), 'utf8'), /Runs|source files/);
  const previous = readlinkSync(join(root, 'current'));
  f.put('src/new.ts', 'export const added = 1;\n');
  assert.equal(f.run('--worktree').status, 0);
  assert.notEqual(readlinkSync(join(root, 'current')), previous);
  assert.equal(readdirSync(join(root, 'generations')).length, 1);
});

test('D7 a damaged brief or folder detail makes the generation missing', (t) => {
  const f = fixture(t);
  assert.equal(f.run('--worktree').status, 0);
  const root = indexRoot(f.repo, f.store);
  writeFileSync(join(root, 'brief.md'), 'damaged');
  assert.equal(f.run('check', '--worktree').status, 1);
  assert.equal(f.run('--worktree').status, 0);
  const folder = join(root, 'folders'), file = readdirSync(folder)[0];
  writeFileSync(join(folder, file), 'damaged');
  assert.equal(f.run('check', '--worktree').status, 1);
});

test('AC11 refuses index writes when the store is inside the target repository', (t) => {
  const f = fixture(t);
  const result = spawnSync(process.execPath, [cli, 'index', '--worktree', '--store', join(f.repo, '.code-map')], { cwd: f.repo, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /outside the repository/);
});
