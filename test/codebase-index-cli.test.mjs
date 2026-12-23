// Exercises all ten public commands on representative framework and mixed-language repositories.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fixture, cli } from './codebase-index-fixtures.mjs';

const cases = [
  ['Next.js', { 'package.json': '{"name":"next-fixture","dependencies":{"next":"16.0.0"}}', 'src/app/page.tsx': 'export default function Page() { return null; }' }],
  ['Electron', { 'package.json': '{"name":"electron-fixture","main":"src/run.ts","devDependencies":{"electron":"40.0.0"}}' }],
  ['mixed TypeScript and Python', { 'service/a.py': 'def run():\n    return 1\n' }],
];
for (const [name, files] of cases) test(`AC7 AC15 all ten commands work on a ${name} fixture`, (t) => {
  const f = fixture(t, files);
  assert.equal(f.run('--worktree').status, 0);
  for (const args of [['brief'], ['folder', 'src'], ['file', 'src/run.ts'], ['symbol', 'run'], ['callers', 'run'], ['route', '/'], ['channel', 'open'], ['hooks']]) {
    const result = f.run(...args, '--worktree');
    assert.equal(result.status, 0, `${args}: ${result.stderr}`);
    assert.match(result.stdout, /^Code-map index/);
    assert.match(result.stdout, /Code: commit [0-9a-f]+ on main,/);
  }
  assert.equal(f.run('--worktree').status, 0);
  const check = f.run('check', '--worktree');
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.equal(check.stdout.trim().split('\n').length, 1);
});

test('AC12 help exposes exactly ten index command lines for an agent harness', () => {
  const result = spawnSync(process.execPath, [cli, 'help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split('\n').filter((line) => line.startsWith('  code-map index')).length, 10);
  const manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
  assert.deepEqual(Object.keys(manifest.dependencies), ['typescript']);
});

test('AC2 AC7 rejects malformed options and retains explicit ref and store in every continuation', (t) => {
  const f = fixture(t);
  assert.equal(f.run('--ref', 'HEAD').status, 0);
  const brief = f.run('brief', '--json');
  assert.match(JSON.parse(brief.stdout).header.check, /--ref HEAD --store/);
  const check = f.run('check', '--json', '--ref', 'HEAD');
  assert.equal(check.status, 0, check.stderr);
  assert.equal(check.stdout.trim().split('\n').length, 1);
  assert.equal(JSON.parse(check.stdout).state, 'current');
  assert.equal(Object.hasOwn(JSON.parse(check.stdout), 'header'), false);
  assert.equal(f.run('brief', '--budget', '-1').status, 1);
  assert.equal(f.run('brief', '--offset', '1.5').status, 1);
  assert.equal(f.run('--ref', 'HEAD', '--worktree').status, 1);
  assert.equal(f.run('unknown').status, 1);
  assert.equal(f.run('file', '../outside.ts').status, 1);
  assert.equal(f.run('brief', '--worktree').status, 1);
  assert.match(f.run('brief', '--worktree').stderr, /selector/);
});
