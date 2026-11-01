// Checks symbol, Next.js route and Electron channel lookups against actual parser facts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './codebase-index-fixtures.mjs';

test('AC4 AC9 symbols include aliases, defaults, duplicates, nested locals and safe re-export cycles', (t) => {
  const f = fixture(t, {
    'src/base.ts': '/** Defines a named value. */\nexport const named = 1;\nexport default function task() {}\nfunction local() {}\nclass Local { method() {} }\n',
    'src/alias.ts': "export { named as alias, default as task } from './base';\nexport * from './cycle';\n",
    'src/cycle.ts': "export * from './alias';\n",
    'src/other.ts': 'export const named = 2;\n',
    'src/user.ts': "import { alias } from './alias';\nexport const result = alias;\n",
    'src/external.ts': "export { missing as imported } from 'unavailable-package';\n",
  });
  assert.equal(f.run('--worktree').status, 0);
  const alias = JSON.parse(f.run('symbol', 'alias', '--json').stdout);
  assert.equal(alias.items[0].declaredIn, 'src/base.ts');
  assert.equal(alias.items[0].language, 'typescript');
  assert.ok(alias.items[0].sourceUsers.includes('src/user.ts'));
  assert.ok(JSON.parse(f.run('symbol', 'named', '--json').stdout).items.length >= 2);
  assert.match(f.run('symbol', 'default').stdout, /src\/base.ts/);
  assert.match(f.run('symbol', 'local').stdout, /^local: local function, src\/base\.ts:4/m);
  assert.match(f.run('symbol', 'Local.method').stdout, /Local.method/);
  assert.match(f.run('symbol', 'absent').stdout, /not found.*UNKNOWN/);
  const external = JSON.parse(f.run('symbol', 'imported', '--json').stdout).items[0];
  assert.equal(external.name, 'imported');
  assert.equal(external.declarationState, 'UNKNOWN');
  assert.ok(Buffer.byteLength(f.run('symbol', 'local').stdout) / 4 <= 500);
});

test('AC4 AC9 AC15 Next.js routes retain groups, slots, interception, parents and uncertain states', (t) => {
  const f = fixture(t, {
    'package.json': JSON.stringify({ name: 'next-fixture', dependencies: { next: '16.0.0' } }),
    '.code-map.json': JSON.stringify({ roots: ['src'] }),
    'src/app/layout.tsx': 'export default function Layout() { return null; }',
    'src/app/loading.tsx': 'export default function Loading() { return null; }',
    'src/app/(shop)/products/[id]/page.tsx': "'use client';\nexport default function Product() { return null; }",
    'src/app/@modal/(.)products/[id]/page.tsx': 'export default function Modal() { return null; }',
    'src/app/docs/[...slug]/page.tsx': 'export default function Docs() { return null; }',
    'src/app/help/[[...slug]]/page.tsx': 'export default function Help() { return null; }',
    'src/app/api/items/route.ts': 'export function GET() {}\nexport function POST() {}',
    'src/pages/_app.tsx': 'export default function App() { return null; }',
    'src/pages/legacy/[id].tsx': 'export default function Legacy() { return null; }',
    'src/pages/api/data.ts': 'export default function handler() {}',
    'app/outside/page.tsx': 'export default function Outside() { return null; }',
  });
  assert.equal(f.run('--worktree').status, 0);
  const products = JSON.parse(f.run('route', '/products/123', '--json').stdout);
  assert.equal(products.items.length, 2);
  assert.ok(products.items[0].parents.some((parent) => parent.path === 'src/app/layout.tsx'));
  assert.match(f.run('route', '/docs/a/b').stdout, /catch-all/);
  assert.match(f.run('route', '/help').stdout, /optional-catch-all/);
  assert.match(f.run('route', '/api/items').stdout, /GET.*POST/);
  assert.match(f.run('route', '/api/data').stdout, /UNKNOWN/);
  assert.match(f.run('route', '/legacy/7').stdout, /not classified/);
  assert.match(f.run('route', '/outside').stdout, /not analyzed/);
  assert.match(f.run('route', 'src/pages/legacy/[id].tsx').stdout, /_app.tsx/);
  assert.match(f.run('route', '/missing').stdout, /not found.*UNKNOWN/);
  assert.ok(Buffer.byteLength(f.run('route', '/help').stdout) / 4 <= 500);
});

test('AC4 AC9 AC15 Electron channels retain shared, page, pattern and unknown process evidence', (t) => {
  const f = fixture(t, {
    'package.json': JSON.stringify({ name: 'electron-fixture', main: 'src/main.ts', devDependencies: { electron: '40.0.0' } }),
    'src/main.ts': "import { BrowserWindow, ipcMain } from 'electron';\nimport { request } from './shared';\nnew BrowserWindow({ webPreferences: { preload: 'src/preload.ts' } });\nipcMain.handle('open', () => 1);\nrequest('open');\n",
    'src/preload.ts': "import { request } from './shared';\nrequest('open');\n",
    'src/shared.ts': "import { ipcRenderer } from 'electron';\nexport function request(channel: string) { return ipcRenderer.invoke(channel); }\nrequest('shared');\n",
    'src/page.ts': "import { ipcRenderer } from 'electron';\nipcRenderer.invoke('open');\nipcRenderer.send(`prefix:${process.pid}`);\nipcRenderer.send(process.env.CHANNEL);\n",
  });
  assert.equal(f.run('--worktree').status, 0);
  assert.match(f.run('channel', 'open').stdout, /main/);
  assert.match(f.run('channel', 'open').stdout, /preload/);
  assert.match(f.run('channel', 'open').stdout, /page, process not proven/);
  assert.match(f.run('channel', 'shared').stdout, /shared/);
  assert.match(f.run('channel', 'prefix:42').stdout, /pattern match/);
  assert.match(f.run('channel', 'absent').stdout, /not found.*UNKNOWN/);
  assert.match(f.run('channel', 'absent').stdout, /UNKNOWN channels: 1/);
  f.put('package.json', JSON.stringify({ name: 'electron-fixture', main: 'missing.js', devDependencies: { electron: '40.0.0' } }));
  assert.equal(f.run('--worktree').status, 0);
  assert.match(f.run('channel', 'open').stdout, /unknown/);
});

test('AC4 a channel with twenty calls fits the provisional lookup limit', (t) => {
  const f = fixture(t, {
    'package.json': JSON.stringify({ name: 'electron-fixture', main: 'src/main.ts', devDependencies: { electron: '40.0.0' } }),
    'src/main.ts': "import { ipcMain } from 'electron';\nipcMain.handle('open', () => 1);\n",
    'src/page.ts': "import { ipcRenderer } from 'electron';\n" + Array.from({ length: 19 }, () => "ipcRenderer.invoke('open');").join('\n'),
  });
  assert.equal(f.run('--worktree').status, 0);
  const result = f.run('channel', 'open');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(Math.ceil(Buffer.byteLength(result.stdout) / 4) <= 500, `${Buffer.byteLength(result.stdout)} bytes`);
});
