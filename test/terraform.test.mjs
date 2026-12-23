import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, cli } from './codebase-index-fixtures.mjs';

const inspect = (f, ...args) => JSON.parse(execFileSync(process.execPath, [cli, 'inspect', ...args, '--summary', '--store', f.store], { cwd: f.repo }));
const config = {
  'infra/main.tf': 'module "db" { source = "./db" }\noutput "url" { value = module.db.url }',
  'infra/db/main.tf.json': JSON.stringify({ variable: { region: {} }, resource: { example_db: { main: { region: '${var.region}' } } }, output: { url: { value: 'private-marker' } } }),
};

test('inspect, index and check share Terraform symbols, local links and changes', (t) => {
  const f = fixture(t, config);
  const summary = inspect(f, '--ref', 'HEAD');
  assert.equal(summary.terraform.files, 2);
  assert.equal(summary.terraform.modules, 2);
  assert.equal(summary.terraform.localLinks, 1);
  assert.equal(summary.terraform.issues, 0);
  assert.doesNotMatch(JSON.stringify(summary), /private-marker/);
  const refresh = f.run('--worktree');
  assert.equal(refresh.status, 0, refresh.stderr);
  const lookup = (kind, name) => JSON.parse(f.run(kind, name, '--json').stdout).items[0];
  assert.equal(lookup('folder', 'infra').language, 'terraform');
  assert.equal(lookup('symbol', 'example_db.main').path, 'infra/db/main.tf.json');
  assert.deepEqual(lookup('file', 'infra/main.tf').imports, ['infra/db/main.tf.json']);
  f.put('infra/main.tf', 'module "db" { source = "./gone" }\noutput "url" { value = var.absent }');
  assert.notEqual(f.run('check', '--worktree').status, 0);
  const after = inspect(f, '--worktree');
  assert.deepEqual(after.findings.byRule.map((r) => r.ruleId).filter((id) => id.startsWith('TF-')).sort(), ['TF-MODULE-MISSING', 'TF-UNDECLARED']);
  const check = JSON.parse(execFileSync(process.execPath, [cli, 'check', '--worktree', '--json', '--store', f.store], { cwd: f.repo }));
  assert.equal(check.issues.length, 2);
});

test('the scanner separates comments, templates, heredocs and module scopes', async () => {
  const { terraformFacts, parseTerraform } = await import('../lib/terraform.mjs');
  const facts = terraformFacts(Object.entries({
    'app/vars.tf': 'variable "key" {}\n# variable "bad" {}\n/* var.hidden */',
    'app/main.tf': 'variable "key" {}\nlocals {\n text = "var.text $\u0024{var.escaped}"\n doc = <<-END\nresource "x" "y" {}\nEND\n}\noutput "x" { value = "${var.bad}" }',
    'app/extra.tf.json': '{"output":{"y":{"value":"${module.unknown.id}"}}}',
    'app/child/main.tf': 'variable "bad" {}',
  }).map(([path, text]) => parseTerraform(path, text)));
  assert.deepEqual(facts.issues.map((i) => i.name).sort(), ['module.unknown', 'var.bad', 'var.key']);
  assert.equal(facts.issues.find((i) => i.name === 'var.bad').line, 8);
  assert.equal(facts.files.flatMap((f) => f.symbols).some((s) => s.name === 'x.y'), false);
});

test('unsupported and private inputs cannot establish missing declarations or expose values', (t) => {
  const f = fixture(t, {
    'a/main.tf': 'module "remote" { source = "https://private-marker" }\noutput "x" { value = var.maybe }',
    'a/bad.tf.json': '{',
    'b/bad.tf': 'resource "x" "y" {',
    'c/secret.tfvars.json': '{"private-marker": 1}',
    'c/terraform.tfstate': 'private-marker',
    'c/.terraform/modules/sub/main.tf': 'variable "private-marker" {}',
  });
  symlinkSync('../c/secret.tfvars.json', join(f.repo, 'a/link.tf.json'));
  const summary = inspect(f, '--worktree');
  assert.equal(summary.terraform.files, 4);
  assert.equal(summary.terraform.unknown.length, 3);
  assert.equal(summary.terraform.issues, 0);
  assert.equal(summary.terraform.externalModules, 1);
  assert.doesNotMatch(JSON.stringify(summary), /private-marker/);
});

test('file selection returns only the selected module file and suppresses attribute-name false positives', (t) => {
  const f = fixture(t, { ...config, 'infra/other.tf': 'output "other" { value = local.config.var.example }' });
  const result = JSON.parse(execFileSync(process.execPath, [cli, 'inspect', '--analysis', inspect(f, '--ref', 'HEAD').analysis.id, '--file', 'infra/other.tf', '--store', f.store], { cwd: f.repo }));
  assert.deepEqual(result.terraform.files.map((file) => file.path), ['infra/other.tf']);
  assert.deepEqual(result.terraform.issues, []);
});

test('overrides, oversize files and symlinks are unknown and private inputs never reach the reader', async () => {
  const { collectTerraform } = await import('../lib/terraform.mjs');
  const paths = ['.terraform/modules/app/main.tf', 'a.tfvars.json', 'terraform.tfstate', 'app/override.tf', 'big.tf', 'link.tf'];
  const files = new Map(paths.map((path) => [path, { file: true, link: path === 'link.tf', size: path === 'big.tf' ? 2000000 : 1 }]));
  const reads = [];
  const report = collectTerraform(paths, { stat: () => files, read: (names) => { reads.push(...names); return new Map([['app/override.tf', '']]); } });
  assert.deepEqual(reads, ['app/override.tf']);
  assert.deepEqual(report.summary.unknown.map((f) => f.path), ['app/override.tf', 'big.tf', 'link.tf']);
});

test('package metadata cannot read a Terraform JSON symlink or bypass the configuration size limit', async (t) => {
  const { collect } = await import('../lib/build.mjs');
  const { defaults } = await import('../lib/project.mjs');
  const f = fixture(t, { 'app/package.json': '{}', 'app/big.tf.json': ' '.repeat(1048577), 'app/example.txt': 'marker' });
  symlinkSync('example.txt', join(f.repo, 'app/link.tf.json'));
  const facts = collect(f.repo, defaults, { worktree: true });
  assert.deepEqual(facts.terraform.summary.unknown.map((file) => file.reason), ['too-large', 'symlink']);
  assert.deepEqual([...facts.texts.keys()].filter((path) => path.endsWith('.tf.json')), []);
});

test('the index never reads Terraform symlinks whose names contain lock', (t) => {
  const f = fixture(t, config);
  symlinkSync('db', join(f.repo, 'infra/clock.tf'));
  const result = f.run('--worktree');
  assert.equal(result.status, 0, result.stderr);
});

test('Terraform JSON comment properties cannot introduce missing references', async () => {
  const { parseTerraform, terraformFacts } = await import('../lib/terraform.mjs');
  const file = parseTerraform('main.tf.json', JSON.stringify({
    '//': '${var.comment}',
    output: { url: { '//': '${module.comment.url}', value: '${var.real}' } },
  }));
  assert.deepEqual(terraformFacts([file]).issues.map((issue) => issue.name), ['var.real']);
});

test('Terraform coverage reflects parsed files and missing module evidence excludes ignored folders', async (t) => {
  const { collect, mapData } = await import('../lib/build.mjs');
  const { defaults } = await import('../lib/project.mjs');
  const f = fixture(t, { ...config, 'infra/app.tf': 'module "m" { source = "./vendor/m" }', 'infra/vendor/m/main.tf': '' });
  const { analysis } = mapData(f.repo, defaults, collect(f.repo, defaults, { ref: 'HEAD' }), 1);
  assert.deepEqual(analysis.terraform.issues, []);
  assert.equal(analysis.completeness.find((r) => r.stack === 'Terraform')?.parsed, 3);
  assert.equal(analysis.completeness.find((r) => r.stack === 'JSON').skipped, 0);
});

test('nested template quotes never turn example text into code', async () => {
  const { parseTerraform } = await import('../lib/terraform.mjs');
  const file = parseTerraform('main.tf', 'locals { m = "${coalesce(local.x, "var.region is required")}" }\noutput "x" { value = "${format("#%s", var.id)}" }');
  assert.equal(file.state, 'SCANNED');
  assert.deepEqual(file.refs.filter((r) => r.name === 'var.region'), []);
});

test('incomplete Terraform modules cannot prove a finding new or resolved', async () => {
  const { parseTerraform, terraformFacts } = await import('../lib/terraform.mjs');
  const { compareFindings } = await import('../lib/compare.mjs');
  const make = (text, findings) => ({ data: { analysis: { files: [], terraform: terraformFacts([
    parseTerraform('app/main.tf', 'locals { x = var.missing }'), parseTerraform('app/vars.tf', text),
  ]) } }, findings });
  const before = make('', [{ id: 'one', fingerprint: 'one', paths: ['app/main.tf'], ruleId: 'TF-UNDECLARED', location: { path: 'app/main.tf' } }]);
  const unknown = make('variable "missing" {', []), fixed = make('variable "missing" {}', []);
  const opts = { comparability: { state: 'COMPARABLE' } };
  assert.equal(compareFindings(before, unknown, opts).counts.unknown, 1);
  assert.equal(compareFindings(unknown, before, opts).statuses.one.baseline, 'UNKNOWN');
  assert.equal(compareFindings(before, fixed, opts).resolved[0].matchedBy, 'absent');
});
