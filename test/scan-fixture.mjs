import { collect, mapData } from '../lib/build.mjs';
import { deriveFindings } from '../lib/findings.mjs';
import { defaults } from '../lib/project.mjs';
import { fixture } from './python-fixtures.mjs';

export function scan(t, files) {
  const root = fixture(t, files);
  const facts = collect(root, defaults, { ref: 'HEAD' });
  const { analysis } = mapData(root, defaults, facts, 1);
  const findings = deriveFindings(analysis);
  return { analysis, cases: analysis.tests.cases, rule: (id) => findings.filter((f) => f.ruleId === id) };
}
