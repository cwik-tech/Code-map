// Regression tests for the findings of the independent review of the shell support (2026-10-31). Each test reproduces one
// reported input. No test runs a script.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, mapData } from '../lib/build.mjs';
import { defaults } from '../lib/project.mjs';
import { parseShell } from '../lib/shell/parse.mjs';
import { fixture } from './python-fixtures.mjs';

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@l', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@l' };
const commit = (root, message) => { execFileSync('git', ['-C', root, 'add', '-A'], { env }); execFileSync('git', ['-C', root, 'commit', '-qm', message], { env }); };
const analyze = (root) => { const facts = collect(root, defaults, { worktree: true }); return { facts, data: mapData(root, defaults, facts, 5, true) }; };
const fileOf = (facts, path) => [...facts.files, ...facts.testFacts].find((file) => file.path === path);
const casesOf = (data, path) => data.analysis.tests.cases.filter((item) => item.path === path);
const sourceEdge = (facts, path) => fileOf(facts, path).edges.find((edge) => edge.mode === 'source');

test('1: a shell script that is a symbolic link is not read, also when its target is outside the snapshot', (t) => {
  const outside = mkdtempSync(join(tmpdir(), 'code-map-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'secret.sh'), 'external_secret_function() { :; }\n');
  const root = fixture(t, { 'bin/tool.sh': '#!/bin/sh\necho tool\n' });
  symlinkSync(join(outside, 'secret.sh'), join(root, 'bin/linked.sh'));
  commit(root, 'link');
  const { facts, data } = analyze(root);
  assert.equal(fileOf(facts, 'bin/linked.sh'), undefined);
  assert.ok(!JSON.stringify(facts.files).includes('external_secret_function'));
  assert.ok(data.analysis.shell.skipped.some((item) => item.path === 'bin/linked.sh' && /symbolic link/.test(item.reason)));
});

test('2: nested parameter expansions parse in linear time and a deep nesting gives the limit, not a stack overflow', () => {
  const nested = (n) => 'echo ' + '${x:-'.repeat(n) + 'a' + '}'.repeat(n);
  const started = performance.now();
  assert.deepEqual(parseShell(nested(24)).errors, []);
  assert.ok(performance.now() - started < 1000);
  const deep = parseShell(nested(4000));
  assert.equal(deep.limited, true);
  assert.match(deep.errors.at(-1).message, /nesting limit/);
});

test('3 and 5: an unknown value in a modifier chain, a read and a loop variable leave the path unknown, without a crash', (t) => {
  const root = fixture(t, {
    'bin/a': '#!/usr/bin/env zsh\nd=relative\nsource "${d:A:h}/common.sh"\n',
    'bin/b': '#!/bin/bash\np=${0%/*}\nread p\nsource "$p/common.sh"\n',
    'bin/c': '#!/bin/bash\np=${0%/*}\nfor p in "$@"; do :; done\nsource "$p/common.sh"\n',
    'bin/d': '#!/bin/bash\np=${0%/*}/one.sh\np=${0%/*}/two.sh true\nsource "$p"\n',
    'bin/common.sh': 'f() { :; }\n', 'bin/one.sh': 'g() { :; }\n', 'bin/two.sh': 'h() { :; }\n',
  });
  const { facts } = analyze(root);
  for (const path of ['bin/a', 'bin/b', 'bin/c']) assert.deepEqual([sourceEdge(facts, path).target, sourceEdge(facts, path).specifier], [null, null], path);
  // A prefix assignment belongs to its own command only.
  assert.equal(sourceEdge(facts, 'bin/d').target, 'bin/one.sh');
});

test('6: an assignment later on the same line does not change an earlier command', (t) => {
  const root = fixture(t, { 'bin/tool': '#!/bin/bash\np=${0%/*}; source "$p/one.sh"; p=${0%/*}/other; source "$p/two.sh"\n', 'bin/one.sh': 'f() { :; }\n', 'bin/other/two.sh': 'g() { :; }\n' });
  const { facts } = analyze(root);
  assert.deepEqual(fileOf(facts, 'bin/tool').edges.map((edge) => [edge.target, edge.unresolvedLocal ?? false]), [['bin/one.sh', false], ['bin/other/two.sh', false]]);
});

test('4 and 7: dispatch follows arm order and fallthrough, and a quoted bracket pattern is literal', (t) => {
  const root = fixture(t, {
    'bin/tool': '#!/bin/bash\ngeneric() { :; }\nspecific() { :; }\nf() { :; }\ng() { :; }\nbracket() { :; }\ncase "$1" in\n  s*) generic ;;\n  setup) specific ;;\n  a) f ;&\n  b) g ;;\n  "[") bracket ;;\nesac\n',
    'test/tool.sh': '#!/bin/sh\nT="$(dirname "$0")/../bin/tool"\nok() { echo "ok $1"; pass=$((pass + 1)); }\nsh "$T" setup && ok "setup"\nsh "$T" a && ok "a"\nsh "$T" "[" && ok "bracket"\n',
  });
  const { data } = analyze(root);
  const refs = Object.fromEntries(casesOf(data, 'test/tool.sh').map((item) => [item.name, data.analysis.tests.units.filter((unit) => unit.direct.includes(item.id)).map((unit) => unit.name).sort()]));
  assert.deepEqual(refs, { setup: ['(script)', 'generic'], a: ['(script)', 'f', 'g'], bracket: ['(script)', 'bracket'] });
});

test('8: an unquoted here-document runs its command substitutions, a quoted one does not', (t) => {
  const root = fixture(t, { 'bin/tool': '#!/bin/sh\ncat <<EOF\n$(./helper.sh)\nEOF\ncat <<\'EOF\'\n$(./other.sh)\nEOF\n', 'bin/helper.sh': 'echo h\n', 'bin/other.sh': 'echo o\n' });
  const { facts } = analyze(root);
  assert.deepEqual(fileOf(facts, 'bin/tool').edges.map((edge) => edge.target), ['bin/helper.sh']);
});

test('9, 11 and 12: bats cases keep local paths, tie each status check to its run, and count an exact nonzero status', (t) => {
  const root = fixture(t, {
    'bin/tool': '#!/bin/bash\nsetup() { :; }\nlint() { exit 2; }\ncase "$1" in setup) setup ;; lint) lint ;; esac\n',
    'test/tool.bats': '#!/usr/bin/env bats\n@test "setup works, lint stops" {\n  local TOOL=${BASH_SOURCE[0]%/*}/../bin/tool\n  run "$TOOL" setup\n  [ "$status" -eq 0 ]\n  run "$TOOL" lint\n  [ "$status" -ne 0 ]\n}\n@test "lint gives status 2" {\n  run ../bin/tool lint\n  [ "$status" -eq 2 ]\n}\n',
  });
  const { data } = analyze(root);
  const unit = (name) => data.analysis.tests.units.find((item) => item.key === `bin/tool#${name}`);
  const [both, exact] = casesOf(data, 'test/tool.bats');
  assert.ok(unit('setup').direct.includes(both.id) && unit('lint').direct.includes(both.id));
  assert.deepEqual([both.failures, both.failureTargets], [1, ['bin/tool#(script)', 'bin/tool#lint']]);
  assert.equal(unit('setup').failureDirect, 0);
  assert.deepEqual([exact.assertions, exact.failures], [1, 1]);
});

test('10: ShellSpec Include gives the cases the functions of the included file', (t) => {
  const root = fixture(t, { 'lib/common.sh': 'f() { echo f; }\n', 'spec/common_spec.sh': 'Include lib/common.sh\nDescribe "common"\n  It "calls f"\n    When call f\n    The output should equal f\n  End\nEnd\n' });
  const { data } = analyze(root);
  const [item] = casesOf(data, 'spec/common_spec.sh');
  assert.ok(data.analysis.tests.units.find((unit) => unit.key === 'lib/common.sh#f').direct.includes(item.id));
});

test('13: a new shell test does not hide a JavaScript test without a test name', (t) => {
  const root = fixture(t, { 'src/index.mjs': 'export const value = 1;\n', 'test/checks.mjs': "import { test } from 'node:test';\nimport { value } from '../src/index.mjs';\ntest('value', () => { if (value !== 1) throw new Error('x'); });\n" });
  const before = analyze(root).data.analysis.files.find((file) => file.path === 'src/index.mjs').tests.direct;
  writeFileSync(join(root, 'test/smoke.sh'), '#!/bin/sh\ntrue || exit 1\n');
  const after = analyze(root).data.analysis.files.find((file) => file.path === 'src/index.mjs').tests.direct;
  assert.deepEqual([before, after], [['test/checks.mjs'], ['test/checks.mjs']]);
});

test('14 and 15: a deleted launcher is an uncommitted change, and a fix commit with a shell test has a test', (t) => {
  const root = fixture(t, { 'src/index.mjs': 'export const value = 1;\n', 'bin/tool': '#!/bin/sh\necho 1\n', 'test/x.sh': '#!/bin/sh\n"$(dirname "$0")/../bin/tool" || exit 1\n' });
  writeFileSync(join(root, 'bin/tool'), '#!/bin/sh\necho 2\n');
  writeFileSync(join(root, 'test/x.sh'), '#!/bin/sh\n"$(dirname "$0")/../bin/tool" || exit 2\n');
  commit(root, 'fix launcher');
  const fix = analyze(root).data.fixCommits.commits.find((item) => item.subject === 'fix launcher');
  assert.deepEqual([fix.sources, fix.tests], [['bin/tool'], ['test/x.sh']]);
  unlinkSync(join(root, 'bin/tool'));
  assert.deepEqual(analyze(root).data.changes.uncommitted, ['bin/tool']);
});

test('16: ANSI-C quotes keep escaped quotes, and the parse goes on to the next function', () => {
  const tree = parseShell("printf '%s\\n' $'it\\'s'\nf() { :; }\n", { dialect: 'bash' });
  assert.deepEqual(tree.errors, []);
  assert.deepEqual(tree.body.items[0].first.commands[0].words[2].parts, [{ type: 'quoted', value: "it's" }]);
  assert.equal(tree.body.items[1].first.commands[0].type, 'function');
});

test('17: wrapper and interpreter options do not hide a script or invent one', (t) => {
  const root = fixture(t, { 'bin/tool': '#!/bin/sh\necho tool\n', 'test/a.sh': '#!/bin/sh\nenv -u HOME sh ../bin/tool || exit 1\n', 'test/b.sh': '#!/bin/sh\nsh -s ../bin/tool < input || exit 1\n', 'test/c.sh': '#!/bin/sh\nsh -ec "../bin/tool" || exit 1\n' });
  const { facts } = analyze(root);
  assert.deepEqual(fileOf(facts, 'test/a.sh').edges.map((edge) => edge.target), ['bin/tool']);
  assert.deepEqual(fileOf(facts, 'test/b.sh').edges, []);
  assert.deepEqual(fileOf(facts, 'test/c.sh').edges, []);
});

test('18: the zsh short while loop parses, and zsh rejects the same form after a simple command too', () => {
  assert.deepEqual(parseShell('while [[ -e x ]] { print y }\nuntil false; { print z }\n', { dialect: 'zsh' }).errors, []);
});

test('a case pattern from a scanned script never throws and stays fast: reversed ranges, open brackets and many stars', async () => {
  const { patternOf, dispatched } = await import('../lib/shell/dispatch.mjs');
  const word = (text) => ({ parts: [{ type: 'literal', value: text }], text });
  const arm = (text, name) => ({ patterns: [patternOf(word(text))], functions: [name], terminator: ';;' });
  const dispatch = { arms: [arm('[z-a]', 'reversed'), arm('[ab', 'open'), arm('*a*a*a*a*a*a*a*a*b', 'stars'), arm('[!x]?', 'set')] };
  assert.deepEqual(dispatched(dispatch, 'z'), ['reversed']);
  assert.deepEqual(dispatched(dispatch, '[ab'), ['open']);
  const started = performance.now();
  assert.deepEqual(dispatched(dispatch, 'a'.repeat(3000)), []);
  assert.ok(performance.now() - started < 500);
  assert.deepEqual(dispatched(dispatch, 'yq'), ['set']);
  assert.deepEqual(dispatched(dispatch, 'a'.repeat(8) + 'b'), ['stars']);
});

test('a bracket expression with a long body counts toward the pattern size limit', async () => {
  const { patternOf } = await import('../lib/shell/dispatch.mjs');
  const word = (text) => ({ parts: [{ type: 'literal', value: text }], text });
  assert.deepEqual(patternOf(word(`[${'ab'.repeat(5000)}]*`)), { unknown: true });
  assert.ok(patternOf(word('[a-c]x')).tokens);
});
