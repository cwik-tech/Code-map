// Keeps mixed-language navigation open for the later Python symbol and docstring phase.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findInterpreter } from '../lib/python/interpreter.mjs';
import { fixture } from './codebase-index-fixtures.mjs';
import { join } from 'node:path';

test('AC13 AC15 mixed repositories list Python lines and importers with an interpreter', { skip: findInterpreter().state !== 'KNOWN' && 'Python interpreter unavailable' }, (t) => {
  const f = fixture(t, { 'service/a.py': 'def run():\n    return 1\n', 'service/b.py': 'from .a import run\nrun()\n' });
  assert.equal(f.run('--worktree').status, 0);
  assert.match(f.run('brief').stdout, /python/);
  const folder = JSON.parse(f.run('folder', 'service', '--json').stdout);
  assert.equal(folder.items.find((item) => item.path === 'service/a.py').lines, 2);
  assert.equal(folder.items.find((item) => item.path === 'service/a.py').importers, 1);
  assert.match(f.run('file', 'service/a.py').stdout, /^service\/a\.py \(python, /m);
});

test('AC13 no interpreter leaves an explicit Python gap and usable TypeScript lookups', (t) => {
  const f = fixture(t, { 'service/a.py': 'def run():\n    return 1\n' });
  const env = { CODE_MAP_PYTHON: join(f.home, 'unavailable-python') };
  assert.equal(f.runEnv(env, '--worktree').status, 0);
  assert.match(f.runEnv(env, 'brief').stdout, /Python facts are not available/);
  assert.match(f.runEnv(env, 'file', 'src/run.ts').stdout, /Runs the task/);
});
