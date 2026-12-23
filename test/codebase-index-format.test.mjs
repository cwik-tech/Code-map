// Checks the compact text of the index outputs, the brief table, the local check time and the ranking of entry points.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './codebase-index-fixtures.mjs';
import { appEntries, htmlScripts } from '../lib/codebase-index/collect.mjs';

const many = Array.from({ length: 12 }, (_, at) => `/** Value ${at}. */\nexport const value${at} = ${at};\n`).join('');

test('folder and file lookups print plain text lines, not JSON', (t) => {
  const f = fixture(t, { 'src/many.ts': many, 'src/use.ts': "import { value1 } from './many';\nexport const used = value1;\n" });
  assert.equal(f.run('--worktree').status, 0);
  const folder = f.run('folder', 'src', '--worktree').stdout, file = f.run('file', 'src/many.ts', '--worktree').stdout;
  for (const text of [folder, file]) assert.doesNotMatch(text, /\["|\{"/);
  assert.match(folder, /^src\/many\.ts \(24 lines, about \d+ tokens, 1 importer, 0 direct tests\) \[no purpose\]$/m);
  assert.match(folder, /^ {2}Exports: value0, value1, /m);
  assert.match(file, /^Exports \(12, 0 without a doc comment\):$/m);
  assert.match(file, /^ {2}value1, \w+, line 4, 1 consumer: /m);
  assert.match(file, /^Importers \(1\): src\/use\.ts$/m);
  const json = JSON.parse(f.run('file', 'src/many.ts', '--worktree', '--json').stdout);
  assert.equal(json.items[0].exports.length, 12);
});

test('a doc comment on the first export is not the file purpose, and a header above it keeps only its own text', (t) => {
  const f = fixture(t, { 'src/doc.ts': '/** Documents one value. */\nexport const one = 1;\n', 'src/both.ts': '// Holds two values.\n/** Documents two. */\nexport const two = 2;\n',
    'src/client.ts': "// Renders the client side.\n'use client';\nexport const three = 3;\n" });
  assert.equal(f.run('--worktree').status, 0);
  const folder = f.run('folder', 'src', '--worktree').stdout;
  assert.match(folder, /^src\/doc\.ts \(.*\) \[(orphan, )?no purpose\]$/m);
  assert.match(folder, /^src\/both\.ts \(.*\)( \[orphan\])?\n {2}Purpose: Holds two values\.\n/m);
  assert.match(folder, /^src\/client\.ts \(.*\)( \[orphan\])?\n {2}Purpose: Renders the client side\.\n/m);
});

test('the brief has one valid Markdown table, with a Purpose column only when a folder has a purpose', (t) => {
  const f = fixture(t, { 'src/lib/a.ts': 'export const a = 1;\n' });
  assert.equal(f.run('--worktree').status, 0);
  const plain = f.run('brief', '--worktree').stdout;
  assert.match(plain, /^\| Folder \| Files \| Total lines \| Largest file \(lines\) \|\n\| --- \| ---: \| ---: \| --- \|\n\| src \| 1 \| 3 \| run\.ts \(3\) \|\n\| src\/lib \| 1 \| 1 \| a\.ts \(1\) \|\n\n/m);
  assert.doesNotMatch(plain, /Purpose \|/);
  f.put('docs/code-map/descriptions.json', JSON.stringify({ folders: { src: 'Runs | tasks.' } }));
  assert.equal(f.run('--worktree').status, 0);
  assert.match(f.run('brief', '--worktree').stdout, /\| Purpose \|\n\| --- \| ---: \| ---: \| --- \| --- \|\n\| src \| 1 \| 3 \| run\.ts \(3\) \| Runs \\\| tasks\. \|\n\| src\/lib \| 1 \| 1 \| a\.ts \(1\) \| no purpose \|\n/);
});

test('the check line shows the same local time as the brief header', (t) => {
  const f = fixture(t);
  assert.equal(f.run('--worktree').status, 0);
  const updated = f.run('brief', '--worktree').stdout.match(/^Updated: (.+)$/m)[1];
  assert.match(updated, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \(local time\)$/);
  assert.equal(f.run('check', '--worktree').stdout, `current; Updated: ${updated}\n`);
});

test('entry points rank Electron roles, HTML scripts and package scripts first and leave out files that only tests start', () => {
  const known = new Set(['electron/main.ts', 'electron/preload.cts', 'src/main.tsx', 'src/tool.ts', 'electron/brain.ts', 'web/app.ts']);
  const texts = new Map([
    ['index.html', '<!-- <script src="/src/old.tsx"></script> -->\n<script type="module" src="/src/main.tsx"></script>\n<script src="https://cdn.example/x.js"></script>'],
    ['web/index.html', '<script type="module" src="./app.ts?v=1"></script>'],
  ]);
  const html = htmlScripts(texts, known);
  assert.deepEqual(html, [{ path: 'src/main.tsx', via: 'index.html', reason: 'html-script' }, { path: 'web/app.ts', via: 'web/index.html', reason: 'html-script' }]);
  const analysis = {
    tests: { testFiles: [{ path: 'tests/integration/brain.test.ts' }] },
    frameworks: { electron: { entries: [{ path: 'electron/preload.cts', role: 'preload' }, { path: 'electron/main.ts', role: 'main' }] } },
    entryPoints: [{ path: 'electron/brain.ts', via: 'tests/integration/brain.test.ts', reason: 'path-start:import' },
      { path: 'electron/main.ts', via: 'package.json', reason: 'package-script' }, { path: 'src/tool.ts', via: 'package.json', reason: 'package-script' }],
  };
  assert.deepEqual(appEntries(analysis, html, known).map((item) => `${item.path} ${item.reason}`),
    ['electron/main.ts electron-main', 'electron/preload.cts electron-preload', 'src/main.tsx html-script', 'web/app.ts html-script', 'src/tool.ts package-script']);
});

test('an HTML module script becomes an entry point, and an edit of the page makes the index stale', (t) => {
  const f = fixture(t, { 'index.html': '<script type="module" src="/src/main.ts"></script>\n', 'src/main.ts': "import { run } from './run';\nrun(1);\n" });
  assert.equal(f.run('--worktree').status, 0);
  assert.match(f.run('brief', '--worktree').stdout, /^Entry points: src\/main\.ts \(html-script\)/m);
  assert.match(f.run('folder', 'src', '--worktree').stdout, /^src\/main\.ts \(.*\) \[entry point, no purpose\]$/m);
  f.put('index.html', '<script type="module" src="/src/run.ts"></script>\n');
  const check = f.run('check', '--worktree');
  assert.equal(check.status, 1);
  assert.match(check.stdout, /content/);
});
