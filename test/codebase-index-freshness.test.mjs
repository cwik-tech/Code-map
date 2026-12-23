// Checks content freshness, commit-only changes and damaged generations through the public CLI.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renameSync, rmSync, writeFileSync, readlinkSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fixture, cli } from './codebase-index-fixtures.mjs';
import { indexRoot } from '../lib/codebase-index/storage.mjs';

test('AC6 D7 check uses one line and exits 1 for missing or damaged generations and 2 when it cannot check', (t) => {
  const f = fixture(t);
  assert.equal(f.run('check', '--worktree').status, 1);
  assert.equal(f.run('--worktree').status, 0);
  const root = indexRoot(f.repo, f.store);
  const current = join(root, readlinkSync(join(root, 'current')));
  writeFileSync(join(current, 'index.json'), '{}');
  const damaged = f.run('check', '--worktree');
  assert.equal(damaged.status, 1);
  assert.equal(damaged.stdout.trim().split('\n').length, 1);
  const outside = spawnSync(process.execPath, [cli, 'index', 'check'], { cwd: f.home, encoding: 'utf8' });
  assert.equal(outside.status, 2);
  assert.equal(outside.stdout.trim().split('\n').length, 1);
});

const changes = [
  ['source edit', (f) => f.put('src/run.ts', 'export const run = 2;')],
  ['source addition', (f) => f.put('src/new.ts', 'export const added = 2;')],
  ['source deletion', (f) => rmSync(join(f.repo, 'src/run.ts'))],
  ['source rename', (f) => renameSync(join(f.repo, 'src/run.ts'), join(f.repo, 'src/renamed.ts'))],
  ['test edit', (f) => f.put('test/run.test.ts', 'import { run } from "../src/run";\nrun(2);')],
  ['description edit', (f) => f.put('docs/code-map/descriptions.json', '{"files":{"src/run.ts":"New purpose."}}')],
  ['settings edit', (f) => f.put('.code-map.json', '{"roots":["src"]}')],
  ['outside-root route edit', (f) => f.put('app/new/page.tsx', 'export default function Page() { return null; }')],
  ['manifest edit', (f) => f.put('package.json', '{"name":"changed","scripts":{"check":"node --check"}}')],
  ['schema edit', (f) => f.put('schema.prisma', 'model Item { id Int @id }')],
  ['env template edit', (f) => f.put('.env.example', 'PUBLIC_NAME=\n')],
  ['resolver edit', (f) => f.put('tsconfig.json', '{"compilerOptions":{"baseUrl":"src"}}')],
];
for (const [name, change] of changes) test(`AC6 detects ${name} by content`, (t) => {
  const f = fixture(t);
  assert.equal(f.run('--worktree').status, 0);
  assert.equal(f.run('check', '--worktree').status, 0);
  change(f);
  const result = f.run('check', '--worktree');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /content.*code-map index --worktree --store/);
});

test('D8 commits, message amendments, same-content rebases and pre-commit refreshes preserve structural freshness', (t) => {
  const f = fixture(t);
  assert.equal(f.run('--worktree').status, 0);
  f.git('commit', '--allow-empty', '-m', 'empty');
  assert.match(f.run('check', '--worktree').stdout, /current.*history.*older commit/);
  assert.equal(f.run('check', '--worktree').status, 0);
  f.git('commit', '--amend', '--allow-empty', '-m', 'new message');
  assert.equal(f.run('check', '--worktree').status, 0);
  const old = f.git('rev-parse', 'HEAD');
  f.git('checkout', '-b', 'rebased');
  f.git('-c', 'user.name=Rebased Test', 'rebase', '--force-rebase', '--root', '--keep-empty');
  assert.notEqual(f.git('rev-parse', 'HEAD'), old);
  assert.equal(f.run('check', '--worktree').status, 0);
  f.put('src/run.ts', 'export const run = 3;');
  assert.equal(f.run('--worktree').status, 0);
  f.git('add', '.'); f.git('commit', '-m', 'already indexed');
  assert.equal(f.run('check', '--worktree').status, 0);
});

test('AC6 ignores coverage and labels but checks the selected committed ref', (t) => {
  const f = fixture(t);
  assert.equal(f.run('--ref', 'HEAD').status, 0);
  f.put('src/run.ts', 'export const run = 123;');
  assert.equal(f.run('check', '--ref', 'HEAD').status, 0);
  f.git('add', '.'); f.git('commit', '-m', 'changed');
  assert.equal(f.run('check', '--ref', 'HEAD').status, 1);
});

test('AC6 mapped symlink content changes invalidate the index', (t) => {
  const f = fixture(t);
  f.put('data.txt', 'export const linked = 1;\n');
  symlinkSync('../data.txt', join(f.repo, 'src/linked.ts'));
  assert.equal(f.run('--worktree').status, 0);
  f.put('data.txt', 'export const linked = 2;\n');
  assert.equal(f.run('check', '--worktree').status, 1);
});

test('AC6 coverage, labels, compiler settings and output settings do not invalidate navigation facts', (t) => {
  const f = fixture(t);
  assert.equal(f.run('--worktree').status, 0);
  f.put('coverage/lcov.info', 'TN:\n');
  f.put('docs/code-map/test-labels.json', '{}');
  f.put('.code-map.json', JSON.stringify({ coverage: 'coverage/lcov.info', typeCheck: true, typeBudgetMs: 1000, out: 'docs/another-map.html', history: 10 }));
  assert.equal(f.run('check', '--worktree').status, 0);
});

test('AC6 adding an imported asset invalidates import-resolution facts', (t) => {
  const f = fixture(t, { 'src/run.ts': "import './style.css';\nexport const run = 1;\n" });
  assert.equal(f.run('--worktree').status, 0);
  f.put('src/style.css', 'body { color: blue; }\n');
  assert.equal(f.run('check', '--worktree').status, 1);
});

test('AC6 an extended compiler configuration in a dot folder invalidates resolver facts', (t) => {
  const f = fixture(t, {
    'tsconfig.json': '{"extends":"./.config/base.json"}',
    '.config/base.json': '{"compilerOptions":{"baseUrl":"..","paths":{"@/*":["src/*"]}}}',
    'src/user.ts': "import { run } from '@/run';\nexport const user = run;\n",
  });
  assert.equal(f.run('--worktree').status, 0);
  f.put('.config/base.json', '{"compilerOptions":{"baseUrl":"..","paths":{"@/*":["other/*"]}}}');
  assert.equal(f.run('check', '--worktree').status, 1);
});
