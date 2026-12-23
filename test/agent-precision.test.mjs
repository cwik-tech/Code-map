// Automated precision calibration test verifying clean real patterns produce zero false positives and seeded defects are caught.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateAgentPrecision } from '../calibration/agent-precision.mjs';

test('agent precision calibration suite passes every clean and seeded case', () => {
  const result = evaluateAgentPrecision();
  assert.equal(result.failed, 0, JSON.stringify(result.checks.filter((c) => !c.ok)));
  assert.equal(result.rate, 1);
});
