import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scan } from './scan-fixture.mjs';

test('Bats distinguishes inline, delegated, dynamic and absent checks without treating stdin arguments as paths', (t) => {
  const { cases, rule } = scan(t, {
    'tests/check.bats': `#!/usr/bin/env bats
load support
@test "inline" {
 node --input-type=module - "$BATS_TEST_DIRNAME" <<'JS'
import assert from 'node:assert/strict';
function check(value) { assert.match(value, /ok/); }
check('ok');
JS
}
@test "text" {
 node - <<'JS'
console.info('assert.match(x, /ok/)');
JS
}
@test "shell" { check_result; }
@test "direct" { node "$BATS_TEST_DIRNAME/check.mjs"; }
@test "dynamic" { node "$BATS_TEST_DIRNAME/case.mjs" "one"; }
@test "empty helper" { node "$BATS_TEST_DIRNAME/noop.mjs"; }
@test "missing" { node "$BATS_TEST_DIRNAME/missing.mjs"; }
@test "empty" { echo hi; }
@test "unchecked run" { run node "$BATS_TEST_DIRNAME/check.mjs"; }
`,
    'tests/support.bash': 'check_result() { [[ "$status" == 0 ]]; }',
    'tests/check.mjs': 'import assert from "node:assert"; assert.equal(value, 3);',
    'tests/case.mjs': 'import { cases } from "./cases.mjs"; await cases[process.argv[2]].run();',
    'tests/cases.mjs': 'export const cases = {};',
    'tests/noop.mjs': 'function unused(){ assert.ok(value); }',
  });
  assert.deepEqual(rule('IMPORT-UNRESOLVED').map((i) => i.facts.specifier), ['tests/missing.mjs']);
  assert.deepEqual(cases.filter((c) => c.assertions).map((c) => c.name), ['inline', 'shell', 'direct']);
  assert.equal(cases.find((c) => c.name === 'dynamic').assertionState, 'UNKNOWN');
  assert.deepEqual(rule('TEST-NO-ASSERTIONS').map((i) => i.location.symbol).sort(), ['empty', 'empty helper', 'missing', 'text', 'unchecked run']);
});

test('chains, fixtures and dynamic callbacks keep status and assertion evidence separate', (t) => {
  const { cases, rule } = scan(t, {
    'web/rows.test.ts': 'import { it } from "vitest"; it.runIf(enabled).each([1, 2])("rows", x => expect(x).toBe(1));',
    'web/fixture.ts': 'import { test as base } from "@playwright/test"; export const test = base.extend({});',
    'web/page.spec.ts': 'import { test } from "./fixture"; const publicationTest = test.extend<{id:string}>({}); publicationTest("page", () => expect(x).toBe(2));',
    'web/other.test.ts': 'it("callback", checks[key]); it("empty", () => {}); const nope = service.extend({}); nope("data", () => {});',
  });
  assert.equal(rule('TEST-UNRECOGNIZED-FILE').length, 0);
  assert.equal(cases.length, 4);
  const rows = cases.find((c) => c.name === 'rows');
  assert.equal(rows.status, 'conditional');
  assert.equal(rows.each, true);
  assert.equal(cases.find((c) => c.name === 'page').assertions, 1);
  assert.equal(cases.find((c) => c.name === 'callback').assertionState, 'UNKNOWN');
  assert.deepEqual(rule('TEST-NO-ASSERTIONS').map((i) => i.location.symbol), ['empty']);
});

test('a race deadline and delayed side effects differ from an unconditional pause', (t) => {
  const { rule } = scan(t, { 'web/time.test.ts': `
    it("deadline", async () => await Promise.race([ready, new Promise(resolve => setTimeout(resolve, 200))]));
    it("release", async () => { const released = new Promise(resolve => { setTimeout(() => { release(); resolve(); }, 400); }); await released; });
    it("pause", async () => await new Promise(resolve => setTimeout(resolve, 20)));
    it("browser", async () => await page.waitForTimeout(100));
  ` });
  assert.deepEqual(rule('TEST-FIXED-WAIT').map((i) => i.location.symbol).sort(), ['browser', 'pause']);
});

test('nested lockfiles back only matching type imports and generated targets require a declaration', (t) => {
  const lock = JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/@types/geojson': { version: '1.0.0', integrity: 'test' } } });
  const { analysis, rule } = scan(t, {
    'web/package.json': '{}', 'web/package-lock.json': lock, 'other/package.json': '{}',
    'web/prisma/schema.prisma': 'generator client {\n provider = "prisma-client"\n output = "../db/generated"\n}\n// generator fake { output = "../fake" }',
    'web/db/index.ts': 'import { Client } from "./generated/client"; import type { Geo } from "geojson";',
    'web/db/runtime.ts': 'import type { Geo } from "geojson"; import "geojson"; import "../fake/client";',
    'other/types.ts': 'import type { Geo } from "geojson";',
    'scripts/ci/run.mjs': 'import "./absent.mjs";',
  });
  assert.equal(analysis.supply.lockfile, 'web/package-lock.json');
  assert.equal(analysis.generatedImports.count, 1);
  assert.deepEqual(rule('IMPORT-UNRESOLVED').map((i) => i.facts.specifier).sort(), ['../fake/client', './absent.mjs']);
  assert.deepEqual(rule('PACKAGE-UNDECLARED').map((i) => i.location.path).sort(), ['other/types.ts', 'web/db/runtime.ts']);
  assert.equal(analysis.packages.typeProviders[0].lockfile, 'web/package-lock.json');
  assert.ok(analysis.files.some((f) => f.path === 'scripts/ci/run.mjs'));
});

test('environment reads include typed parameters and parsed schemas, excluding unrelated object keys', (t) => {
  const { rule } = scan(t, {
    'web/package.json': '{}', 'web/.env.example': 'REGION=\nSTYLE=\nUNUSED=\n',
    'web/config.ts': `import { z } from "zod";
      const other = z.object({ UNUSED: z.string() });
      const schema = z.object({ STYLE: z.string() }).transform(x => x);
      function config(env: NodeJS.ProcessEnv = process.env) {
        schema.parse(env);
        return env.REGION ?? env.UNLISTED;
      }`,
  });
  assert.deepEqual(rule('ENV-UNUSED').map((i) => i.location.symbol), ['UNUSED']);
  assert.deepEqual(rule('ENV-UNDECLARED').map((i) => i.location.symbol), ['UNLISTED']);
});

test('nested projects retain separate inventory and optional imports remain visible', (t) => {
  const lock = JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/@types/foo': { version: '1' } } });
  const { analysis, rule } = scan(t, {
    'package.json': '{}', 'package-lock.json': '{"lockfileVersion":3,"packages":{}}',
    'client/package.json': '{}', 'client/package-lock.json': lock,
    'client/map.ts': 'import type { Foo } from "foo"; try { await import("./optional"); } catch { fallback(); }',
    'service/package.json': '{}', 'service/package-lock.json': 'bad',
    'service/map.ts': 'import type { Foo } from "foo"; import "./required";',
  });
  assert.deepEqual(analysis.supply.lockfiles.map((l) => l.state), ['read', 'read', 'invalid']);
  assert.deepEqual(rule('PACKAGE-UNDECLARED').map((i) => i.location.path), ['service/map.ts']);
  assert.deepEqual(rule('IMPORT-UNRESOLVED').map((i) => i.facts.specifier), ['./required']);
  assert.equal(analysis.conditionalImports[0].specifier, './optional');
});

test('typed environment parameters support fixed lists of keys and exclude shadowed parameters', (t) => {
  const { rule } = scan(t, {
    'web/package.json': '{}', 'web/.env.example': 'DB_HOST=\nDB_PORT=\nUNUSED=\n',
    'web/config.ts': `const fields = ['DB_HOST','DB_PORT'] as const;
      function config(env: Environment) {
        const get = (env: Other) => env.UNUSED;
        return fields.map(key => env[key]);
      }`,
  });
  assert.deepEqual(rule('ENV-UNUSED').map((i) => i.location.symbol), ['UNUSED']);
});

test('Bats shell predicates and implicit stdin count, dynamic helper calls remain unknown', (t) => {
  const { cases, rule } = scan(t, {
    'tests/extra.bats': `@test "negative" { ! grep -q nope result; }
@test "positive" { grep -rq yes result; }
@test "guarded" { awk 'END { exit ok ? 0 : 1 }' file; }
@test "plain" { awk '{print $0}' file; }
@test "implicit" {
 node --input-type=module <<'JS'
import assert from "node:assert";
assert.ok(value);
JS
}
@test "helper" {
 node - "$BATS_TEST_DIRNAME" <<'JS'
const { verify } = await import(process.argv[2] + '/helper.mjs');
verify(value);
JS
}
@test "bounded" {
 until [ -s "$file" ]; do
   tries=$((tries+1))
   [ "$tries" -le 100 ]
   sleep 0.1
 done
}
@test "pause" { sleep 1; }
`,
  });
  assert.equal(cases.find((c) => c.name === 'helper').assertionState, 'UNKNOWN');
  assert.deepEqual(rule('TEST-NO-ASSERTIONS').map((i) => i.location.symbol).sort(), ['pause', 'plain']);
  assert.deepEqual(rule('TEST-FIXED-WAIT').map((i) => i.location.symbol), ['pause']);
});

test('a conditionally loaded file does not excuse a required local dependency', (t) => {
  const { rule } = scan(t, { 'src/index.mjs': `
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    require('./missing.cjs');
  ` });
  assert.deepEqual(rule('IMPORT-UNRESOLVED').map((i) => i.facts.specifier), ['./missing.cjs']);
});

test('nested lockfile edits count as changed regression dependencies', async () => {
  const { testDependencies } = await import('../lib/test-dependencies.mjs');
  const result = testDependencies({ base: [], head: [] }, null, null, { changes: [] }, [{ path: 'web/package-lock.json' }]);
  assert.deepEqual(result.changedLockfiles, ['web/package-lock.json']);
});

test('a scripts folder alone does not displace a root entry point', (t) => {
  const { analysis } = scan(t, { 'app.js': 'export const start = 1;', 'scripts/tool.js': 'export const tool = 1;' });
  assert.deepEqual(analysis.files.map((file) => file.path).sort(), ['app.js', 'scripts/tool.js']);
});

test('a local parser receives the process environment while an unrelated parser receives ordinary data', (t) => {
  const { rule } = scan(t, {
    'web/package.json': '{}', 'web/.env.example': 'STYLE=\nUNUSED=\n',
    'web/map.ts': `import { z } from "zod";
      const settings = z.object({ STYLE: z.string() }).transform(x => x);
      function parse(env: Readonly<Record<string, string | undefined>>) { return settings.parse(env); }
      function other(env: Record<string, string>) { return z.object({ UNUSED: z.string() }).parse(env); }
      const result = parse(process.env);
      other({ UNUSED: 'value' });`,
  });
  assert.deepEqual(rule('ENV-UNUSED').map((i) => i.location.symbol), ['UNUSED']);
});

test('an unused dynamic import is not a delegated assertion', (t) => {
  const { rule } = scan(t, { 'tests/body.bats': `@test "import only" {
 node --input-type=module - <<'JS'
await import('node:path');
JS
}
` });
  assert.deepEqual(rule('TEST-NO-ASSERTIONS').map((i) => i.location.symbol), ['import only']);
});

test('inline checks and unresolved dispatch can coexist in one Bats case', (t) => {
  const { cases } = scan(t, { 'tests/body.bats': `@test "adapter" {
 node --input-type=module - <<'JS'
import assert from 'node:assert';
assert.ok(value);
await cases[process.argv[2]]();
JS
}
` });
  assert.equal(cases[0].assertions, 1);
  assert.equal(cases[0].assertionState, 'UNKNOWN');
});

test('nested npm v1 inventories report missing license and script evidence', async () => {
  const { readSupply } = await import('../lib/supply/lockfile.mjs');
  const { supplyGaps } = await import('../lib/supply/summary.mjs');
  const files = new Map([
    ['package-lock.json', '{"lockfileVersion":3,"packages":{}}'],
    ['web/package.json', '{}'],
    ['web/package-lock.json', '{"lockfileVersion":1,"dependencies":{"dep":{"version":"1"}}}'],
  ]);
  const gaps = supplyGaps(readSupply([...files.keys()], files));
  assert.equal(gaps.find((g) => g.key === 'lockfileVersion1')?.count, 1);
});

test('Bats Node input recognizes CommonJS assertion bindings and leaves callback dispatch unknown', (t) => {
  const { cases, rule } = scan(t, { 'tests/body.bats': `@test "commonjs" {
 node - <<'JS'
const { match: check } = require("node:assert/strict");
check(value, /ok/);
JS
}
@test "callback" {
 node - <<'JS'
const test = require('node:test');
test('delegated', () => assert.equal(actual, expected));
JS
}
@test "other" {
 node - <<'JS'
const { match: check } = require("other");
check(value, /ok/);
JS
}
` });
  assert.equal(cases[0].assertions, 1);
  assert.equal(cases[1].assertionState, 'UNKNOWN');
  assert.deepEqual(rule('TEST-NO-ASSERTIONS').map((i) => i.location.symbol), ['other']);
});

test('only a bound on the incremented polling counter explains a sleep', (t) => {
  const { rule } = scan(t, { 'tests/poll.bats': `@test "unrelated" {
 while [ -f flag ]; do
   items=(one two)
   [ "$size" -lt 100 ]
   sleep 1
 done
}
@test "counter" {
 while [ "$tries" -lt 100 ]; do
   sleep 1
   tries=$((tries+1))
 done
}
` });
  assert.deepEqual(rule('TEST-FIXED-WAIT').map((i) => i.location.symbol), ['unrelated']);
});

test('createRequire alone cannot make a missing package optional', (t) => {
  const { rule } = scan(t, { 'package.json': '{}', 'src/main.mjs': `
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    require('required-package');
    try { require('optional-package'); } catch { fallback(); }
  ` });
  assert.deepEqual(rule('PACKAGE-UNDECLARED').map((i) => i.location.symbol), ['required-package']);
});
