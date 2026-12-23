import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { analyzeFile, createResolver } from '../lib/analyze.mjs';
import { renderPage } from '../lib/build.mjs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const template = readFileSync(new URL('../lib/viewer.html', import.meta.url), 'utf8');
const section = (start, end) => template.slice(template.indexOf(start), template.indexOf(end, template.indexOf(start)));
const file = (path, lines = 100) => ({ path, lines, declarations: [], imports: [], summary: '' });
function viewer(files, roots = ['src'], historyFiles = []) {
  const DATA = { project: 'Example', files, roots, history: { files: historyFiles, snapshots: [] }, folders: {}, modules: {} };
  const source = section('const byPath =', '/* ---------- derived facts')
    + section('function moduleOfPath(', 'function moduleLinks(')
    + section('function squarify(', '/* ---------- rendering the map')
    + section('function folderPanel(', "panel.addEventListener('toggle'")
    + section('function fileRow(', 'function filePanel(')
    + section('function esc(', 'function day(')
    + section('function askButton(', 'function askAbout(');
  return (expression) => JSON.parse(runInNewContext(source + '\nJSON.stringify(' + expression + ')', { DATA }));
}

const application = [file('src/features/chat/server/send.ts'), file('src/features/persona/components/Card.tsx'), file('src/app/page.tsx')];

test('adding auxiliary scripts preserves the application overview and module details', () => {
  const read = viewer([...application, file('backups/db/backup.sh', 27), file('ux-audit/audit.sh', 30)]);
  assert.equal(read('BASE'), 'src');
  assert.equal(read("nodes.get('src/features').kind"), 'module');
  assert.deepEqual(read('MODULE_ORDER'), ['features', 'app']);
  assert.ok(read("layout(root, {x:0,y:0,w:1200,h:900}).some(p => p.node.id === 'src/features/chat')"));
  assert.equal(read("nodes.get('backups/db/backup.sh').file.lines"), 27);
  assert.equal(read("moduleOfPath('backups/db/backup.sh')"), null);
  assert.equal(read("ancestors(nodes.get('backups/db/backup.sh'))[1].name"), 'Other code');
});

test('multiple source roots retain their own folders in the overview', () => {
  const read = viewer([...application, file('electron/main.ts')], ['src', 'electron']);
  assert.equal(read('BASE'), '');
  assert.deepEqual(read('MODULE_ORDER'), ['src', 'electron']);
});

test('a repository root selection maps top-level files without an auxiliary group', () => {
  const read = viewer([file('tool.mjs'), file('lib/parser.mjs')], ['.']);
  assert.equal(read('BASE'), '');
  assert.equal(read("nodes.get('tool.mjs').parent === root"), true);
});

test('large folders show a summary and offer the complete list on demand', () => {
  const files = Array.from({ length: 984 }, (_, i) => file(`src/features/chat/server/action-${i}.ts`, i + 1));
  const read = viewer([...files, file('src/app/page.tsx')]);
  const html = read("folderPanel(nodes.get('src/features/chat'))");
  assert.match(html, /984/);
  assert.match(html, /Subfolders/);
  assert.match(html, /server/);
  assert.match(html, /Largest files/);
  assert.match(html, /Show all 984 files/);
  assert.equal((html.match(/data-go="[^"]+\.ts"/g) ?? []).length, 6);
  assert.doesNotMatch(html, /<b>action-0\.ts<\/b>/);
});

test('source roots keep their module identity when only a deep subtree has files', () => {
  assert.equal(viewer([file('src/features/chat/server/send.ts')])('BASE'), 'src');
});

test('history-only auxiliary files remain reachable without changing the initial selection', () => {
  const read = viewer(application, ['src'], ['backups/removed.sh']);
  assert.equal(read("ancestors(nodes.get('backups/removed.sh'))[1].name"), 'Other code');
  assert.equal(read("nodes.has('')"), false);
  assert.equal(read('state.focus === root && state.selected === root'), true);
});

const chrome = process.env.CODE_MAP_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
test('the generated viewer opens modules, expands folder files and navigates auxiliary scripts', {
  skip: existsSync(chrome) ? false : 'Set CODE_MAP_CHROME to an installed Chrome executable', timeout: 30000,
}, (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'code-map-navigation-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const paths = [...Array.from({ length: 20 }, (_, i) => `src/features/chat/server/action-${i}.ts`), 'src/app/page.tsx', 'backups/backup.sh'];
  const resolver = createResolver(new Set(paths), { aliases: [], baseUrl: null });
  const files = paths.map((path) => ({ ...analyzeFile(path, 'export const value = 1;', resolver), tests: [], source: 'export const value = 1;', status: 'missing', summary: '' }));
  const data = { project: 'Example', ref: 'working tree', sha: 'fixture', roots: ['src'], modules: {}, folders: {}, budgets: {}, tour: [], files,
    tests: 0, testFiles: [], rules: [], coverage: null, history: { files: paths, snapshots: [] },
    changes: { commits: [], base: null, uncommitted: null }, coChanges: { changes: {}, partners: {} } };
  const probe = `<script>
    const out = document.createElement('pre'); out.id = 'navigation-result';
    try {
      const tiles = () => [...document.querySelectorAll('#map .tile:not(.leaving)')];
      const named = (name) => tiles().find(el => el.querySelector('.label b')?.textContent === name);
      const initial = tiles().map(el => el.querySelector('.label b')?.textContent);
      named('features').click();
      const module = panel.textContent.includes('Largest files') && panel.textContent.includes('Module');
      named('chat').click();
      const before = panel.querySelectorAll('.row[data-go$=".ts"]').length;
      const details = panel.querySelector('details[data-folder-files]');
      details.addEventListener('toggle', () => {
        try {
          const after = details.querySelectorAll('.row').length;
          const fullPath = details.textContent.includes('src/features/chat/server/action-0.ts');
          const other = [...document.querySelectorAll('#crumbs button')].find(el => el.textContent === 'Other code');
          const observer = new MutationObserver(() => {
            const script = named('backup.sh');
            if (!script) return;
            observer.disconnect(); script.click();
            out.textContent = JSON.stringify({ initial, module, before, after, fullPath, script: panel.textContent.includes('backup.sh') });
            document.body.append(out);
          });
          observer.observe(mapEl, { childList: true, subtree: true });
          other.click();
        } catch (error) { out.textContent = JSON.stringify({ error: String(error) }); }
        document.body.append(out);
      }, { once: true });
      details.open = true;
    } catch (error) { out.textContent = JSON.stringify({ error: String(error) }); document.body.append(out); }
  </script>`;
  const path = join(folder, 'map.html');
  writeFileSync(path, renderPage(data, null).replace('</body>', probe + '</body>'));
  const run = spawnSync(chrome, ['--headless', '--disable-gpu', '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + join(folder, 'profile'), '--virtual-time-budget=3000', '--dump-dom', pathToFileURL(path).href],
  { encoding: 'utf8', timeout: 25000, maxBuffer: 10 * 1024 * 1024 });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  const match = /<pre id="navigation-result">([\s\S]*?)<\/pre>/.exec(run.stdout);
  assert.ok(match, 'the viewer initializes and finishes navigation');
  const result = JSON.parse(match[1].replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'));
  assert.equal(result.error, undefined, result.error);
  assert.ok(result.initial.includes('chat'));
  assert.equal(result.module, true);
  assert.equal(result.before, 6);
  assert.equal(result.after, 20);
  assert.equal(result.fullPath, true);
  assert.equal(result.script, true);
});
