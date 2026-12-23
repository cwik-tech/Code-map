import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scan } from './scan-fixture.mjs';
import { collect } from '../lib/build.mjs';
import { defaults } from '../lib/project.mjs';
import { fixture } from './python-fixtures.mjs';

test('adding a script preserves comparable roots and finds both broken imports', (t) => {
  const root = fixture(t, { 'lib/app.mjs': 'export const value = 1;' });
  const base = collect(root, defaults, { ref: 'HEAD' });
  const { analysis, rule } = scan(t, { 'lib/app.mjs': 'import "./gone";', 'scripts/tool.mjs': 'import "./broken";' });
  assert.equal(analysis.files.length, 2);
  assert.deepEqual(rule('IMPORT-UNRESOLVED').map((item) => item.location.path).sort(), ['lib/app.mjs', 'scripts/tool.mjs']);
  assert.deepEqual(collect(fixture(t, { 'lib/app.mjs': '', 'scripts/tool.mjs': '' }), defaults, { ref: 'HEAD' }).roots, base.roots);
});

test('Vitest interleaved conditional modifiers preserve expected failures', (t) => {
  const { cases } = scan(t, { 'time.test.ts': 'it.runIf(flag).fails("a", () => {}); it.fails.runIf(flag)("b", () => {}); it.skipIf(ci).concurrent("c", () => {});' });
  assert.deepEqual(cases.map((c) => [c.status, c.expectedFailure]), [['conditional', true], ['conditional', true], ['conditional', false]]);
});

test('only imported Playwright fixtures establish extended test aliases', (t) => {
  const { cases, analysis } = scan(t, {
    'base.ts': 'import { test as base } from "@playwright/test"; export const test = base.extend({});',
    'more.ts': 'import { test as base } from "./base"; export const admin = base.extend({});',
    'page.spec.ts': 'import { admin as base } from "./more"; const custom = base.extend({}); custom("page", () => expect(x).toBe(1));',
    'other.spec.ts': 'import { test } from "./validator"; const check = test.extend({}); check("input", () => {});',
    'validator.ts': 'export const test = service;',
  });
  assert.deepEqual(cases.map((c) => c.name), ['page']);
  assert.equal(analysis.tests.testFiles.find((f) => f.path === 'page.spec.ts').framework, 'playwright');
});

test('Bats follows direct wrappers and local helpers and keeps unknown delegates visible', (t) => {
  const { cases, rule } = scan(t, {
    'tests/check.mjs': 'import assert from "node:assert"; assert.ok(x);',
    'tests/run.bats': `check_body() { node "$BATS_TEST_DIRNAME/check.mjs"; }
@test "wrapper" { env MODE=test node "$BATS_TEST_DIRNAME/check.mjs"; }
@test "local" { check_body; }
@test "dispatch" { node "$script"; }
@test "delegated" {
 node - <<'JS'
import { verify } from "./helper.mjs";
verify(value);
JS
}
@test "immediate" {
 node - <<'JS'
(async () => { assert.ok(value); })();
JS
}
@test "callback" {
 node - <<'JS'
items.forEach(item => assert.ok(item));
JS
}
@test "eval" { node --eval="doSomething()" "$BATS_TEST_DIRNAME"; }
@test "tool" { env MODE=test echo ok; }
`,
  });
  assert.deepEqual(rule('IMPORT-UNRESOLVED'), []);
  assert.deepEqual(cases.filter((c) => c.assertions).map((c) => c.name), ['wrapper', 'local', 'immediate', 'callback']);
  assert.deepEqual(cases.filter((c) => c.assertionState).map((c) => c.name), ['dispatch', 'delegated', 'eval']);
});

test('a type name alone cannot establish an undeclared key and schema parsing follows aliases', (t) => {
  const { rule } = scan(t, { 'package.json': '{}', '.env.example': 'A=\nB=\n', 'config.ts': `
    function domain(env: Environment) { return env.DB; }
    const base = z.object({ A: z.string() });
    const parsed = base.extend({ B: z.string() }).transform(x => x);
    parsed.parse(process.env as Record<string, string>);
  ` });
  assert.deepEqual(rule('ENV-UNUSED'), []);
  assert.deepEqual(rule('ENV-UNDECLARED'), []);
});

test('a broken sibling cannot hide the sole readable nested inventory or its v1 limits', async (t) => {
  const { compareSupply } = await import('../lib/supply/compare.mjs');
  const { analysis } = scan(t, { 'app/package.json': '{}', 'app/package-lock.json': '{"lockfileVersion":1,"dependencies":{}}',
    'other/package.json': '{}', 'other/package-lock.json': 'bad' });
  assert.equal(analysis.supply.lockfile, 'app/package-lock.json');
  assert.match(compareSupply(analysis.supply, analysis.supply).reasons.join(' '), /version 1|unread/);
});
