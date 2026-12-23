// Regression tests covering TS property callbacks, fast-check, SYNTAX-ERROR formatting,
// zsh/Bats parsing, Python loaders, multi-root discovery, templates, Next.js 16 entries,
// @types/* packages, dev/test roles, generated targets, semantic test rename matching,
// index callers, Rust/Tauri indexing, Playwright->Next.js links, boundaries.json, and `code-map check`.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeFile, createResolver } from '../lib/analyze.mjs';
import { analyzeProject } from '../lib/analysis.mjs';
import { deriveFindings } from '../lib/findings.mjs';
import { parseShell } from '../lib/shell/parse.mjs';
import { collectShell } from '../lib/shell/collect.mjs';
import { detectRoots, isScaffoldTemplate } from '../lib/project.mjs';
import { nextEntryFiles } from '../lib/frameworks/next-routes.mjs';
import { linkE2eRoutes } from '../lib/frameworks/next-e2e-links.mjs';
import { readBoundariesInventory } from '../lib/contracts/boundaries-inventory.mjs';
import { detectGeneratedTargets, markGeneratedEdges } from '../lib/generated-targets.mjs';
import { testWeakening } from '../lib/verify-change.mjs';
import { analyzePackages } from '../lib/packages/index.mjs';
import { collectRust } from '../lib/rust/collect.mjs';
import { collectTauri } from '../lib/rust/tauri.mjs';

const cli = fileURLToPath(new URL('../bin/code-map.mjs', import.meta.url));

function makeRepo(t, files) {
  const home = mkdtempSync(join(tmpdir(), 'code-map-fixes-'));
  const repo = join(home, 'repo'), store = join(home, 'store');
  mkdirSync(repo, { recursive: true });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const put = (path, text) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  for (const [p, text] of Object.entries(files)) put(p, text);
  git('add', '.'); git('commit', '-qm', 'init');
  const run = (...args) => spawnSync(process.execPath, [cli, ...args, '--store', store], { cwd: repo, encoding: 'utf8', timeout: 60000 });
  return { home, repo, store, put, git, run };
}

test('TS property-access callbacks stay active and fast-check assertions count', () => {
  const resolve = createResolver(new Set(['src/math.ts', 'test/math.test.ts']), { aliases: [], baseUrl: null });
  const src = analyzeFile('src/math.ts', 'export const add = (a: number, b: number) => a + b;\n', resolve);
  const testCode = [
    "import { it, expect } from 'vitest';",
    "import fc from 'fast-check';",
    "import { add } from '../src/math';",
    "import { ext } from './external';",
    "const cases = { valid: () => { expect(add(1, 2)).toBe(3); } };",
    "it('local prop', cases.valid);",
    "it('external prop', ext.run);",
    "it('todo only name');",
    "it('property test', () => { fc.assert(fc.property(fc.integer(), (n) => add(n, 0) === n)); });",
  ].join('\n');
  const tf = analyzeFile('test/math.test.ts', testCode, resolve, { tests: true });
  const byName = new Map(tf.testScan.cases.map((c) => [c.name, c]));
  assert.equal(byName.get('local prop').status, 'active');
  assert.equal(byName.get('local prop').assertions, 1);
  assert.equal(byName.get('external prop').status, 'active');
  assert.equal(byName.get('external prop').bodyKnown, false);
  assert.equal(byName.get('todo only name').status, 'todo');
  assert.equal(byName.get('property test').assertions, 1);

  const d = { project: 'x', ref: 'w', sha: '0', files: [src], testFiles: [{ ...tf, scan: tf.testScan }], coChanges: { changes: {} }, changes: {} };
  const findings = deriveFindings(analyzeProject(d));
  assert.equal(findings.some((f) => f.ruleId === 'TEST-PARKED' && f.location.symbol === 'external prop'), false);
  assert.equal(findings.some((f) => f.ruleId === 'TEST-NO-ASSERTIONS' && f.location.symbol === 'external prop'), false);
  assert.equal(findings.some((f) => f.ruleId === 'TEST-NO-ASSERTIONS' && f.location.symbol === 'property test'), false);
  assert.equal(findings.some((f) => f.ruleId === 'TEST-PARKED' && f.location.symbol === 'todo only name'), true);
});

test('SYNTAX-ERROR uses language-specific parser label and diagnostics line/message', () => {
  const analysis = {
    files: [], sharedTypes: [], cycles: { all: [], value: [] },
    syntaxErrors: [
      { path: 'scripts/a.zsh', language: 'shell', test: false, errors: 1, diagnostics: [{ line: 12, column: 3, message: 'Bad token.' }] },
      { path: 'tools/b.py', language: 'python', test: true, errors: 2, diagnostics: [{ line: 4, column: 1, message: 'invalid syntax' }] },
      { path: 'src/c.ts', language: null, test: false, errors: 1, line: 7, message: 'Expected ";"' },
    ],
  };
  const findings = deriveFindings(analysis).filter((f) => f.ruleId === 'SYNTAX-ERROR');
  const byPath = new Map(findings.map((f) => [f.location.path, f]));
  assert.match(byPath.get('scripts/a.zsh').text, /^The shell parser reports 1 syntax error.*line 12: Bad token\./);
  assert.match(byPath.get('tools/b.py').text, /^The Python parser reports 2 syntax errors.*line 4: invalid syntax/);
  assert.match(byPath.get('src/c.ts').text, /^The TypeScript parser reports 1 syntax error.*line 7: Expected ";"/);
  assert.ok(!findings.some((f) => f.text.includes('undefined')));
});

test('zsh =(...) and [[ == (#i)... ]] parse cleanly and Bats load/run -0/-1/sourced helpers work', () => {
  const zsh = 'f() {\n  [[ $1 == (#i)(http|https)://* ]] || return 1\n  [[ $2 == \\[*\\](|:*) ]] || return 1\n  local x\n  x=$(cat =(print -rn -- ok))\n}\n';
  assert.deepEqual(parseShell(zsh, { dialect: 'zsh' }).errors, []);

  const files = {
    'test/helper.bash': 'assert_ok() { [ "$1" = "ok" ]; }\n',
    'test/app.bats': [
      'load "$BATS_TEST_DIRNAME/helper"',
      '@test "passes with run -0" {',
      '  run -0 echo ok',
      '}',
      '@test "fails with run -1" {',
      '  run -1 false',
      '}',
      '@test "uses loaded helper" {',
      '  assert_ok ok',
      '}',
      '@test "guarded return" {',
      '  true || return 1',
      '}',
    ].join('\n'),
    'test/lib.zsh': 'check() { if [[ $1 == $2 ]]; then print "PASS $3"; else print "FAIL $3"; fi; }\n',
    'test/pure/one.sh': '#!/usr/bin/env zsh\nsource "${0:A:h}/../lib.zsh"\ncheck a a "equal"\n',
  };
  const paths = Object.keys(files);
  const res = collectShell(paths, (ps) => new Map(ps.filter((p) => files[p]).map((p) => [p, files[p]])),
    (ps) => new Map(ps.map((p) => [p, { file: true, link: false, size: files[p]?.length ?? 0 }])));
  const bats = res.testFacts.find((f) => f.path === 'test/app.bats');
  const helper = res.testFacts.find((f) => f.path === 'test/helper.bash');
  const pure = res.testFacts.find((f) => f.path === 'test/pure/one.sh');
  const lib = res.testFacts.find((f) => f.path === 'test/lib.zsh');
  assert.equal(helper.testScan.runnable, false);
  assert.equal(lib.testScan.runnable, false);
  assert.ok(bats.testScan.cases.every((c) => c.assertions >= 1));
  assert.equal(bats.testScan.cases.find((c) => c.name === 'fails with run -1').failures.length, 1);
  assert.equal(pure.testScan.cases.length, 1);
  assert.equal(pure.testScan.cases[0].name, 'equal');
});

test('multi-root sibling packages are discovered alongside src and scaffold templates are excluded', () => {
  const paths = ['package.json', 'src/index.ts', 'core/package.json', 'core/engine.ts', 'cli/tsconfig.json', 'cli/main.ts', 'scripts/gen.ts', 'factory/stacks/node-ts/files/src/a.ts'];
  const roots = detectRoots(paths, {}, JSON.stringify({ name: 'mono' }));
  assert.deepEqual(roots, ['src', 'cli', 'core']);
  assert.equal(isScaffoldTemplate('factory/stacks/node-ts/files/src/a.ts'), true);
  assert.equal(isScaffoldTemplate('src/index.ts'), false);
  assert.equal(isScaffoldTemplate('scaffolds/app/index.ts', { templates: ['scaffolds/**'] }), true);
});

test('Next.js 16 instant and route handlers stay entry-point exports even when unit tested', () => {
  const texts = new Map([['package.json', JSON.stringify({ dependencies: { next: '16.0.0' } })]]);
  const entries = nextEntryFiles(['package.json', 'src/app/orders/page.tsx', 'src/app/api/orders/route.ts'], texts);
  assert.equal(entries.get('src/app/orders/page.tsx').has('instant'), true);
  assert.equal(entries.get('src/app/api/orders/route.ts').has('GET'), true);
  const resolve = createResolver(new Set(['src/app/api/orders/route.ts', 'test/orders.test.ts']), { aliases: [], baseUrl: null });
  const route = analyzeFile('src/app/api/orders/route.ts', 'export async function GET() { return new Response("ok"); }\nexport const instant = true;\n', resolve);
  const tf = analyzeFile('test/orders.test.ts', "import { test } from 'vitest';\nimport { GET } from '../src/app/api/orders/route';\ntest('get', () => { GET(); });\n", resolve, { tests: true });
  const analysis = analyzeProject({ files: [route], testFiles: [{ ...tf, scan: tf.testScan }], coChanges: { changes: {} }, changes: {} }, { frameworkExports: entries });
  const getExport = analysis.files[0].exports.find((e) => e.name === 'GET');
  assert.equal(getExport.usage, 'entry-point');
  assert.equal(deriveFindings(analysis).some((f) => f.ruleId === 'EXPORT-TEST-ONLY' || f.ruleId === 'EXPORT-UNREFERENCED'), false);
});

test('@types/* satisfies type-only imports in check and setup/e2e files avoid PACKAGE-DEV-ONLY', (t) => {
  const texts = new Map([['package.json', JSON.stringify({ name: 'app', devDependencies: { '@types/geojson': '7946.0.14', vitest: '3.0.0' } })]]);
  const resolve = () => null;
  const src = analyzeFile('src/map.ts', "import type { Feature } from 'geojson';\nexport type F = Feature;\n", resolve);
  const setup = analyzeFile('vitest.setup.ts', "import { beforeAll } from 'vitest';\nbeforeAll(() => {});\n", resolve);
  const e2e = analyzeFile('live-e2e/helper.ts', "import { describe } from 'vitest';\ndescribe('x', () => {});\n", resolve);
  const pkg = analyzePackages({ repository: '/tmp', texts, paths: ['package.json', 'src/map.ts', 'vitest.setup.ts', 'live-e2e/helper.ts'], files: [src, setup, e2e], testFacts: [], aliases: { aliases: [], baseUrl: null, projects: [] }, entryPoints: { files: [], unresolved: [] }, resolve });
  assert.equal(pkg.leads.undeclared.length, 1);
  assert.equal(pkg.leads.undeclared[0].typeOnly, true);
  assert.equal(pkg.leads.undeclared[0].typesDeclared, '@types/geojson');
  assert.equal(pkg.leads.devOnly.length, 0);

  const { put, run } = makeRepo(t, {
    'package.json': JSON.stringify({ name: 'app', devDependencies: { '@types/geojson': '7946.0.14' } }),
    'src/index.ts': 'export const ok = 1;\n',
  });
  put('src/map.ts', "import type { Feature } from 'geojson';\nexport type F = Feature;\n");
  const check = JSON.parse(run('check', '--worktree', '--json').stdout);
  assert.equal(check.status, 'CLEAN');
  assert.deepEqual(check.issues, []);
});

test('declared Prisma and dist* generated targets are classified instead of IMPORT-UNRESOLVED', () => {
  const texts = new Map([
    ['prisma/schema.prisma', 'generator client {\n  provider = "prisma-client-js"\n  output = "../src/generated/prisma"\n}\n'],
    ['packages/core/package.json', JSON.stringify({ name: 'core', types: './dist-types/index.d.ts' })],
  ]);
  const prefixes = detectGeneratedTargets(texts, null);
  assert.deepEqual(prefixes, ['packages/core/dist-types', 'src/generated/prisma']);
  const files = [{ path: 'src/db.ts', imports: [{ target: null, specifier: './generated/prisma/client', unresolvedLocal: true, line: 1 }], edges: [{ target: null, specifier: './generated/prisma/client', unresolvedLocal: true, line: 1 }] }];
  const info = markGeneratedEdges(files, prefixes, null);
  assert.equal(info.count, 1);
  assert.equal(files[0].edges[0].generatedTarget, 'src/generated/prisma');
  assert.equal(files[0].edges[0].unresolvedLocal, false);
});

test('bounded 1-to-1 semantic test rename matching ignores ambiguous collapses', () => {
  const mk = (cases, units) => ({ tests: { unreadable: [], cases, units } });
  const base = mk([
    { id: 0, path: 'test/a.test.ts', suite: '', name: 'old title', status: 'active', expectedFailure: false, assertions: 2, failures: 1, kinds: ['throws'], failureTargets: ['src/a.ts#fn'], line: 1 },
  ], [{ key: 'src/a.ts#fn', direct: [0] }]);
  const headUnique = mk([
    { id: 0, path: 'test/a.test.ts', suite: '', name: 'new title', status: 'active', expectedFailure: false, assertions: 2, failures: 1, kinds: ['throws'], failureTargets: ['src/a.ts#fn'], line: 1 },
  ], [{ key: 'src/a.ts#fn', direct: [0] }]);
  assert.equal(testWeakening(base, headUnique, [], {}, []).removed.length, 0);

  const baseTwo = mk([
    { id: 0, path: 'test/a.test.ts', suite: '', name: 'one', status: 'active', expectedFailure: false, assertions: 2, failures: 1, kinds: ['throws'], failureTargets: ['src/a.ts#fn'], line: 1 },
    { id: 1, path: 'test/a.test.ts', suite: '', name: 'two', status: 'active', expectedFailure: false, assertions: 2, failures: 1, kinds: ['throws'], failureTargets: ['src/a.ts#fn'], line: 5 },
  ], [{ key: 'src/a.ts#fn', direct: [0, 1] }]);
  assert.equal(testWeakening(baseTwo, headUnique, [], {}, []).removed.length, 2);
});

test('Rust/Tauri navigation, Playwright E2E links, boundaries.json, index callers and code-map check work end-to-end', (t) => {
  const { repo, store, put, git, run } = makeRepo(t, {
    'package.json': JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test' } }),
    'src/math.ts': '// Math helper.\n/** Adds two numbers. */\nexport function add(a: number, b: number) { return a + b; }\n',
    'src/app.ts': "// Uses math.\nimport { add } from './math';\nexport const sum = add(1, 2);\n",
    'test/math.test.ts': "import { test, expect } from 'vitest';\nimport { add } from '../src/math';\ntest('adds', () => { expect(add(1, 2)).toBe(3); });\n",
    'src-tauri/Cargo.toml': '[package]\nname = "demo-tauri"\nversion = "0.1.0"\n',
    'src-tauri/src/main.rs': '/// Greets user.\n#[tauri::command]\npub fn greet(name: &str) -> String { format!("hi {name}") }\nfn main() { tauri::generate_handler![greet]; }\n',
    'src/tauri-client.ts': "import { invoke } from '@tauri-apps/api/core';\nexport const sayHi = () => invoke('greet', { name: 'a' });\n",
    'scripts/ci/boundaries.json': JSON.stringify({ boundaries: [{ handler: 'src/app.ts', tests: ['test/math.test.ts'] }] }),
  });

  // External index + callers + Rust/Tauri channels.
  const idx = run('index', '--worktree');
  assert.equal(idx.status, 0, idx.stderr);
  assert.equal(existsSync(join(repo, '.code-map')), false);
  const callers = JSON.parse(run('index', 'callers', 'add', '--json').stdout);
  assert.equal(callers.items[0].sourceCallers.some((c) => c.path === 'src/app.ts'), true);
  assert.equal(callers.items[0].testCallers.some((c) => c.path === 'test/math.test.ts'), true);
  const channels = JSON.parse(run('index', 'channel', 'greet', '--json').stdout);
  assert.equal(channels.items[0].channel, 'greet');
  assert.equal(channels.items[0].calls.length, 2);
  const missing = run('index', 'symbol', 'DoesNotExist').stdout;
  assert.match(missing, /not found in indexed languages.*rust.*UNKNOWN/i);

  // Playwright E2E route links and boundaries inventory.
  const e2e = linkE2eRoutes([{ path: 'src/app/api/orders/route.ts', kind: 'route', url: '/api/orders' }],
    ['e2e/orders.spec.ts'], new Map([['e2e/orders.spec.ts', "test('ok', async ({ request }) => { await request.get('http://localhost:3000/api/orders?limit=5'); });"]]));
  assert.equal(e2e.length, 1);
  assert.equal(e2e[0].routePath, 'src/app/api/orders/route.ts');
  const b = readBoundariesInventory(['scripts/ci/boundaries.json'], new Map([['scripts/ci/boundaries.json', JSON.stringify({ boundaries: [{ handler: 'src/app.ts', tests: ['test/math.test.ts'] }] })]]));
  assert.equal(b.entries[0].provenance, 'declared-inventory');

  // code-map check: clean edit vs broken import.
  put('src/app.ts', "// Uses math.\nimport { add } from './math';\nexport const sum = add(2, 3);\n");
  const cleanCheck = JSON.parse(run('check', '--worktree', '--json').stdout);
  assert.equal(cleanCheck.status, 'CLEAN');
  assert.equal(cleanCheck.testsToRun.some((item) => item.path === 'test/math.test.ts'), true);

  put('src/app.ts', "// Broken.\nimport { missing } from './nope';\nexport const sum = missing;\n");
  const badCheck = JSON.parse(run('check', '--worktree', '--json').stdout);
  assert.equal(badCheck.status, 'ACTION_NEEDED');
  assert.equal(badCheck.issues.some((item) => item.ruleId === 'IMPORT-UNRESOLVED'), true);
  assert.equal(existsSync(join(store, 'indexes')), true);
});
