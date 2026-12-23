// Checks the public CLI, stored facts and annotation rules on isolated repositories.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { analyzeFile, createResolver } from '../lib/analyze.mjs';
import { fixture, cli } from './codebase-index-fixtures.mjs';
import { spawnSync } from 'node:child_process';
import { indexRoot, readIndex } from '../lib/codebase-index/storage.mjs';
import { loadAnalysis } from '../lib/store.mjs';

test('AC7 AC8 AC16 refresh publishes a readable brief and independent file facts without changing analysis identity', (t) => {
  const f = fixture(t), result = f.run('--worktree');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Code-map index/);
  assert.equal(existsSync(join(f.repo, '.code-map')), false, 'index writes nothing into the repository');
  const brief = readFileSync(join(indexRoot(f.repo, f.store), 'brief.md'), 'utf8');
  assert.match(brief, /Updated:.*\nCode:/);
  assert.match(brief, /index check --worktree --store/);
  assert.equal(f.git('status', '--porcelain'), '');
  assert.equal(f.run('check', '--worktree').status, 0);
  rmSync(join(f.store, 'analyses'), { recursive: true, force: true });
  const file = f.run('file', 'src/run.ts', '--json');
  assert.equal(file.status, 0, file.stderr);
  const output = JSON.parse(file.stdout);
  assert.equal(output.items[0].purpose, 'Runs the task.');
  assert.equal(output.items[0].bytes, Buffer.byteLength(readFileSync(join(f.repo, 'src/run.ts'))));
  assert.equal(output.items[0].exports[0].name, 'run');
  assert.match(output.items[0].exports[0].signature, /value: number/);
});

test('D3 reads purpose before any first statement and skips license comments', () => {
  const resolver = createResolver(new Set(['src/a.ts']), { aliases: [], baseUrl: null });
  assert.equal(analyzeFile('src/a.ts', '// Describes a value.\nexport const a = 1;\n', resolver).header, 'Describes a value.');
  assert.equal(analyzeFile('src/a.ts', '/* Copyright 2026. Licensed under Apache. */\n// Describes a value.\nconst a = 1;\n', resolver).header, 'Describes a value.');
});

test('AC1 AC3 AC17 default outputs are complete and brief lists count omitted entries', (t) => {
  const files = Object.fromEntries(Array.from({ length: 18 }, (_, i) => [`src/task${i}.ts`, `// Runs task ${i}.\nexport const task${i} = ${i};\n`]));
  const f = fixture(t, files);
  assert.equal(f.run('--worktree').status, 0);
  const brief = f.run('brief'), folder = JSON.parse(f.run('folder', 'src', '--json').stdout);
  assert.ok(Math.ceil(Buffer.byteLength(brief.stdout) / 4) <= 2000);
  assert.match(brief.stdout, /left out/);
  assert.equal(folder.items.length, 19);
  assert.equal(folder.omitted, 0);
  assert.ok(Math.ceil(Buffer.byteLength(f.run('file', 'src/run.ts').stdout) / 4) <= 1500);
});

test('AC2 budget pages preserve each ranked file once and include all output bytes', (t) => {
  const f = fixture(t, Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`src/t${i}.ts`, `export const t${i} = ${i};\n`])));
  assert.equal(f.run('--worktree').status, 0);
  assert.match(f.run('folder', 'src', '--budget', '1').stderr, /minimum/);
  const first = f.run('folder', 'src', '--json', '--budget', '700');
  assert.equal(first.status, 0, first.stderr);
  const firstPage = JSON.parse(first.stdout);
  const second = f.run('folder', 'src', '--json', '--budget', '700', '--offset', String(firstPage.items.length));
  for (const result of [first, second]) {
    assert.equal(result.status, 0, result.stderr);
    assert.ok(Math.ceil(Buffer.byteLength(result.stdout) / 4) <= 700);
  }
  const pages = [firstPage, JSON.parse(second.stdout)], paths = pages.flatMap((page) => page.items.map((item) => item.path));
  assert.equal(pages[1].omitted, 0);
  assert.equal(paths.length, 16);
  assert.equal(new Set(paths).size, 16);
  assert.match(pages[0].next, /--offset/);
});

test('AC8 AC16 copied facts equal stored analysis and derived facts equal source inputs', (t) => {
  const f = fixture(t, {
    'src/old.ts': 'export const old = 1;\n',
    'src/stale.ts': 'export const stale = 1;\n',
    'src/user.ts': "import { run } from './run';\nexport const user = run(1);\n",
    'test/run.test.ts': "import { run } from '../src/run';\nrun(1);\n",
    'docs/code-map/descriptions.json': JSON.stringify({ files: { 'src/old.ts': 'Describes the old file.', 'src/stale.ts': { summary: 'Obsolete.', api: 'old' } }, folders: { src: 'Runs tasks.' } }),
    'prisma/schema.prisma': 'model Item {\n id Int @id\n}\n',
  });
  const inspect = spawnSync(process.execPath, [cli, 'inspect', '--summary', '--worktree', '--store', f.store], { cwd: f.repo, encoding: 'utf8' });
  assert.equal(inspect.status, 0, inspect.stderr);
  const before = JSON.parse(inspect.stdout).analysis.id;
  assert.equal(f.run('--worktree').status, 0);
  const index = readIndex(f.repo, f.store), stored = loadAnalysis(f.store, before);
  assert.equal(index.analysisId, before);
  assert.equal(index.files.length, 4);
  for (const path of ['src/run.ts', 'src/old.ts', 'src/stale.ts', 'src/user.ts']) {
    const file = index.files.find((item) => item.path === path);
    const original = stored.data.analysis.files.find((item) => item.path === file.path);
    const { language, purpose, purposeSource, bytes, tokens, exports, ...copied } = file;
    const { language: originalLanguage, ...originalFacts } = original;
    assert.deepEqual({ ...copied, exports: exports.map(({ signature, documented, ...exp }) => exp) }, originalFacts);
    assert.deepEqual(file.imports, original.imports);
    assert.deepEqual(file.importers, original.importers);
    assert.deepEqual(file.tests, original.tests);
    assert.deepEqual(file.declarations, original.declarations);
    assert.equal(file.lines, original.lines);
    assert.deepEqual(file.exports.map(({ signature, documented, ...exp }) => exp), original.exports);
    assert.equal(file.bytes, Buffer.byteLength(readFileSync(join(f.repo, file.path))));
    assert.equal(file.tokens, Math.ceil(file.bytes / 4));
  }
  assert.deepEqual(index.frameworks, stored.data.analysis.frameworks);
  assert.deepEqual(index.schemas, stored.data.schemas);
  assert.deepEqual(index.changes, stored.data.changes);
  assert.deepEqual(index.scripts.map((item) => item.name), ['build', 'test']);
  assert.equal(index.files.find((item) => item.path === 'src/old.ts').purpose, 'Describes the old file.');
  assert.equal(index.files.find((item) => item.path === 'src/stale.ts').purpose, 'no purpose');
  assert.match(f.run('brief').stdout, /Database models: Item/);
  assert.match(f.run('file', 'src/old.ts').stdout, /^ {2}old, .*, no doc: /m);
  assert.match(f.run('file', 'package.json').stdout, /build.*test/);
  assert.match(f.run('file', 'prisma/schema.prisma').stdout, /Item/);
  f.put('docs/code-map/descriptions.json', JSON.stringify({ files: { 'src/old.ts': 'Revises the old purpose.', 'src/run.ts': 'A lower-priority description.' } }));
  assert.equal(f.run('--worktree').status, 0);
  const refreshed = readIndex(f.repo, f.store);
  assert.equal(refreshed.files.find((item) => item.path === 'src/old.ts').purpose, 'Revises the old purpose.');
  assert.equal(refreshed.files.find((item) => item.path === 'src/run.ts').purpose, 'Runs the task.');
});

test('AC3 a file with thirty short exports fits the provisional file limit', (t) => {
  const f = fixture(t, { 'src/many.ts': '// Exposes constants.\n' + Array.from({ length: 30 }, (_, i) => `export const value${i} = ${i};`).join('\n') });
  assert.equal(f.run('--worktree').status, 0);
  const result = f.run('file', 'src/many.ts');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(Math.ceil(Buffer.byteLength(result.stdout) / 4) <= 1500, `${Buffer.byteLength(result.stdout)} bytes`);
});

test('AC17 a large unbudgeted lookup flushes every byte before the CLI exits', (t) => {
  const purpose = 'x'.repeat(120000), f = fixture(t, { 'src/large.ts': `// ${purpose}\nexport const large = 1;\n` });
  assert.equal(f.run('--worktree').status, 0);
  const result = f.run('folder', 'src', '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotThrow(() => JSON.parse(result.stdout), 'the pipe contains a complete JSON document');
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.items.find((item) => item.path === 'src/large.ts').purpose, purpose);
});
