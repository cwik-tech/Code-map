// Shell scripts in the full analysis: launcher functions, dependencies, control flow and the cases of shell tests.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { collect, mapData } from '../lib/build.mjs';
import { defaults } from '../lib/project.mjs';
import { deriveFindings } from '../lib/findings.mjs';
import { changeImpact } from '../lib/impact/reach.mjs';
import { fixture } from './python-fixtures.mjs';

const launcher = [
  '#!/usr/bin/env zsh',
  '# tool - a small launcher.',
  'setopt pipe_fail',
  'SELF=${0:A}',
  'HOME_DIR=${SELF:h:h}',
  'source "$HOME_DIR/lib/common.sh"',
  'source "${0:A:h}/missing.sh"',
  '[[ -f ~/.toolrc ]] && source ~/.toolrc',
  '[[ -f $HOME/.toolrc2 ]] && . "$HOME/.toolrc2"',
  '/usr/bin/true',
  'die() { print -u2 -r -- "tool: $*"; exit 1 }',
  'cmd_setup() {',
  '  [[ -d $1 ]] || die "no folder"',
  '  log "setup $1"',
  '  touch "$HOME_DIR/ran-marker"',
  '}',
  'cmd_lint() {',
  '  zsh "$HOME_DIR/scripts/lint" "$@" || return 2',
  '  node "$HOME_DIR/scripts/report.mjs"',
  '}',
  'usage() { print "usage: tool setup|lint" }',
  'cmd=${1:-}',
  '(( $# )) && shift',
  'case $cmd in',
  '  setup) cmd_setup "$@" ;;',
  '  lint|check) cmd_lint "$@" ;;',
  '  help|"") usage ;;',
  '  *) usage >&2; exit 1 ;;',
  'esac',
  '',
].join('\n');

const toolTest = [
  '#!/usr/bin/env zsh',
  '# tool.sh - tests for bin/tool with a fake helper.',
  'here=${0:A:h}',
  'TOOL="$here/../bin/tool"',
  'export FAKE="$here/fake-tool"',
  'pass=0; fail=0; OUT=""; RC=0',
  't() { OUT=$(zsh "$TOOL" "$@" 2>&1); RC=$? }',
  'check() {',
  '  local name=$1; shift',
  '  if eval "$*"; then print -r -- "ok    $name"; pass=$(( pass + 1 ))',
  '  else print -r -- "FAIL  $name"; fail=$(( fail + 1 )); fi',
  '}',
  't setup "$here"; check "setup works" \'(( RC == 0 ))\'',
  'check "setup prints nothing" \'[[ -z $OUT ]]\'',
  't lint bad; check "lint stops on bad input" \'(( RC != 0 ))\'',
  't; check "no arguments print the usage"\'[[ $OUT == *usage* ]]\'',
  '(( fail == 0 ))',
  '',
].join('\n');

function repository(t) {
  const root = fixture(t, {
    'bin/tool': launcher,
    'lib/common.sh': '#!/bin/sh\n# Shared helpers.\nlog() { printf "%s\\n" "$*"; }\n',
    'scripts/lint': '#!/usr/bin/env bash\nset -euo pipefail\nfor f in "$@"; do\n  [[ -f $f ]] || { echo "missing $f" >&2; exit 3; }\ndone\n',
    'scripts/report.mjs': 'export function report() { return 1; }\nreport();\n',
    'bin/data': 'not a script\n',
    'test/tool.sh': toolTest,
    'test/fake-tool': '#!/usr/bin/env zsh\nprint -r -- "{\\"ok\\":true}"\n',
    'test/lint.bats': '#!/usr/bin/env bats\n@test "lint accepts a file" {\n  run ../scripts/lint lint.bats\n  [ "$status" -eq 0 ]\n}\n@test "lint rejects a missing file" {\n  run ../scripts/lint none\n  [ "$status" -ne 0 ]\n}\n@test "later" {\n  skip "not yet"\n}\n',
    'test/common_test.sh': '#!/bin/bash\n. "$(dirname "$0")/../lib/common.sh"\ntestLog() { assertEquals "a" "$(log a)"; }\n. shunit2\n',
    'spec/tool_spec.sh': 'Describe "tool"\n  It "prints the usage"\n    When run script bin/tool help\n    The output should include "usage"\n  End\n  xIt "is parked"\n  End\nEnd\n',
    'test/fixtures/sample.sh': '#!/bin/sh\necho fixture\n',
    'test/smoke.sh': '#!/bin/sh\n"$(dirname "$0")/../scripts/lint" README || exit 1\n[ -f out ] || { echo "no output"; exit 2; }\necho done\n',
  });
  chmodSync(join(root, 'bin/tool'), 0o755);
  return root;
}

const analyze = (root) => { const facts = collect(root, defaults, { worktree: true }); return { facts, data: mapData(root, defaults, facts, 5, true) }; };

test('shell sources become mapped files with functions, complexity, failure exits and dependencies', (t) => {
  const root = repository(t);
  const { facts, data } = analyze(root);
  const files = new Map(data.analysis.files.map((file) => [file.path, file]));
  assert.deepEqual([...files.keys()].filter((path) => files.get(path).language === 'shell').sort(), ['bin/tool', 'lib/common.sh', 'scripts/lint']);
  assert.ok(!files.has('bin/data') && !facts.files.some((file) => file.path === 'test/fixtures/sample.sh'));
  // Shell folders are not source roots, so a new script folder keeps two analyses comparable.
  assert.deepEqual(data.analysis.shell.roots, ['bin', 'lib', 'scripts']);
  assert.ok(!data.roots.includes('bin'));
  const tool = files.get('bin/tool');
  assert.deepEqual(tool.declarations.map((item) => item.name), ['(script)', 'die', 'cmd_setup', 'cmd_lint', 'usage']);
  const setup = tool.declarations.find((item) => item.name === 'cmd_setup');
  assert.deepEqual([setup.complexity.cyclomatic, setup.failureExits.map((exit) => exit.kind)], [2, ['exit']]);
  assert.deepEqual(tool.declarations.find((item) => item.name === 'cmd_lint').failureExits.map((exit) => exit.kind), ['return']);
  const edge = (target, mode) => tool.imports.find((item) => item.target === target && item.mode === mode);
  assert.deepEqual(edge('lib/common.sh', 'source').valueNames, ['log']);
  // Paths outside the repository (home folder, absolute commands) are no edges. Only the missing repository file stays unresolved.
  assert.deepEqual(tool.imports.filter((item) => !item.target).map((item) => item.specifier), ['bin/missing.sh']);
  assert.equal(edge('scripts/lint', 'exec').kind, 'value');
  assert.equal(edge('scripts/report.mjs', 'exec').kind, 'side-effect');
  const shell = facts.files.find((file) => file.path === 'bin/tool').shell;
  assert.deepEqual([shell.dialect, shell.options, shell.tools], ['zsh', ['pipefail'], ['node', 'touch', 'zsh']]);
  assert.deepEqual(shell.subcommands.map((item) => item.word), ['setup', 'lint', 'check', 'help', '']);
  // The code that a script runs is a started path, so its export is an entry point and not an unreferenced export.
  assert.ok(data.startedPaths.entries.some((entry) => entry.path === 'scripts/report.mjs' && entry.reason === 'path-start:shell'));
  assert.equal(data.analysis.shell.state, 'KNOWN');
  assert.deepEqual(data.analysis.shell.dialects, { bash: 2, bats: 1, sh: 3, zsh: 3 });
  const findings = deriveFindings(data.analysis);
  assert.ok(findings.some((item) => item.ruleId === 'IMPORT-UNRESOLVED' && item.location.path === 'bin/tool' && item.facts.specifier === 'bin/missing.sh'));
  assert.ok(!findings.some((item) => item.ruleId.startsWith('EXPORT-') && item.location.path === 'scripts/report.mjs'));
  assert.ok(!findings.some((item) => item.ruleId === 'IMPORT-NAME-MISSING'));
  const row = data.analysis.completeness.find((item) => item.stack === 'Shell');
  assert.deepEqual([row.discovered, row.parsed, row.malformed], [10, 9, 0]);
  assert.deepEqual(data.unreadableTests, []);
  // Nothing ran: the setup command of the launcher would have written this file.
  assert.equal(existsSync(join(root, 'ran-marker')), false);
});

test('ad hoc check helpers give cases that link to the launcher functions that their action reaches', (t) => {
  const root = repository(t);
  const { data } = analyze(root);
  const tests = data.analysis.tests;
  const cases = tests.cases.filter((item) => item.path === 'test/tool.sh');
  assert.deepEqual(cases.map((item) => item.name), ['setup works', 'setup prints nothing', 'lint stops on bad input', 'no arguments print the usage[[ $OUT == *usage* ]]']);
  assert.deepEqual(cases.map((item) => item.assertions), [1, 1, 1, 0]);
  assert.deepEqual(cases.map((item) => item.failures), [0, 0, 1, 0]);
  assert.deepEqual(cases.find((item) => item.name === 'lint stops on bad input').failureTargets, ['bin/tool#(script)', 'bin/tool#cmd_lint']);
  const unit = (name) => tests.units.find((item) => item.key === `bin/tool#${name}`);
  assert.equal(unit('cmd_lint').status, 'direct');
  assert.deepEqual(unit('cmd_setup').direct.map((id) => tests.cases[id].name), ['setup works', 'setup prints nothing']);
  assert.ok(unit('usage').viaIds.length || unit('usage').direct.length);
  // A check that joins its name and its condition into one argument has no condition.
  assert.ok(deriveFindings(data.analysis).some((item) => item.ruleId === 'TEST-NO-ASSERTIONS' && item.location.path === 'test/tool.sh' && item.location.line === 16));
  const kinds = Object.fromEntries(tests.testFiles.map((file) => [file.path, [file.kind, file.framework]]));
  assert.deepEqual(kinds, { 'spec/tool_spec.sh': ['tests', 'shellspec'], 'test/common_test.sh': ['tests', 'shunit2'], 'test/fake-tool': ['helper', 'shell'], 'test/lint.bats': ['tests', 'bats'],
    'test/smoke.sh': ['tests', 'shell script'], 'test/tool.sh': ['tests', 'shell'] });
  const toolFile = tests.testFiles.find((file) => file.path === 'test/tool.sh');
  assert.deepEqual([toolFile.inferred, toolFile.effects], ['integration', ['process']]);
  const edges = data.testFiles.find((file) => file.path === 'test/tool.sh').edges;
  assert.deepEqual(edges.map((item) => [item.target, item.mode]), [['test/fake-tool', 'path'], ['bin/tool', 'exec']]);
});

test('bats, shunit2 and ShellSpec cases have their status, assertions and references', (t) => {
  const root = repository(t);
  const { data } = analyze(root);
  const of = (path) => data.analysis.tests.cases.filter((item) => item.path === path).map((item) => [item.name, item.status, item.assertions, item.failures]);
  assert.deepEqual(of('test/lint.bats'), [['lint accepts a file', 'active', 1, 0], ['lint rejects a missing file', 'active', 1, 1], ['later', 'skipped', 0, 0]]);
  assert.deepEqual(of('test/common_test.sh'), [['testLog', 'active', 1, 0]]);
  assert.deepEqual(of('spec/tool_spec.sh'), [['prints the usage', 'active', 1, 0], ['is parked', 'skipped', 0, 0]]);
  // A one-scenario script is one case, and each conditional failure exit is one of its assertions.
  assert.deepEqual(of('test/smoke.sh'), [['smoke', 'active', 2, 0]]);
  const log = data.analysis.tests.units.find((item) => item.key === 'lib/common.sh#log');
  assert.ok(log.direct.some((id) => data.analysis.tests.cases[id].path === 'test/common_test.sh'));
  const lint = data.analysis.tests.units.find((item) => item.key === 'scripts/lint#(script)');
  assert.equal(lint.status, 'direct');
});

test('a change to a launcher selects the shell tests that run it, and the analysis ID follows script edits', async (t) => {
  const root = repository(t);
  const { data } = analyze(root);
  const impact = changeImpact(data.analysis, ['bin/tool']);
  assert.ok(impact.tests.some((item) => item.path === 'test/tool.sh'));
  assert.ok(impact.tests.some((item) => item.path === 'spec/tool_spec.sh'));
  const { analysisInputs, analysisId } = await import('../lib/inputs.mjs');
  const before = analysisId(analysisInputs(root, defaults, { worktree: true }, null));
  writeFileSync(join(root, 'bin/tool'), launcher.replace('usage: tool', 'usage: the tool'));
  assert.notEqual(analysisId(analysisInputs(root, defaults, { worktree: true }, null)), before);
});

test('a committed snapshot reads extensionless scripts from Git, not from the working tree', (t) => {
  const root = repository(t);
  writeFileSync(join(root, 'bin/tool'), '#!/usr/bin/env node\nconsole.log(1);\n');
  const facts = collect(root, defaults, { ref: 'HEAD' });
  assert.ok(facts.files.some((file) => file.path === 'bin/tool' && file.language === 'shell'));
  execFileSync('git', ['-C', root, 'commit', '-qam', 'node tool'], { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@l', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@l' } });
  assert.ok(!collect(root, defaults, { ref: 'HEAD' }).files.some((file) => file.path === 'bin/tool'));
});

test('a shell test with syntax errors stays unreadable, so verify gives no verdict about its removed cases', (t) => {
  const root = fixture(t, { 'bin/tool': '#!/bin/sh\necho tool\n', 'test/broken.sh': '#!/bin/sh\nif true; then\n  echo open\n', 'test/fine.sh': '#!/bin/sh\n./bin/tool || exit 1\n' });
  const { data } = analyze(root);
  assert.deepEqual(data.unreadableTests, ['test/broken.sh']);
  assert.ok(data.analysis.syntaxErrors.some((item) => item.path === 'test/broken.sh' && item.test));
});
