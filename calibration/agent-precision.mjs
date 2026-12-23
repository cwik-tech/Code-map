// Automated agent-precision calibration harness replaying real multi-language patterns
// (kept outside calibration/real/, which is reserved strictly for human-authored labels).
import { createResolver, analyzeFile } from '../lib/analyze.mjs';
import { analyzeProject } from '../lib/analysis.mjs';
import { deriveFindings, checkRules } from '../lib/findings.mjs';
import { parseShell } from '../lib/shell/parse.mjs';
import { detectRoots } from '../lib/project.mjs';
import { nextEntryFiles } from '../lib/frameworks/next-routes.mjs';
import { detectGeneratedTargets, markGeneratedEdges } from '../lib/generated-targets.mjs';

/** Runs representative clean and defective patterns and returns precision/recall metrics. */
export function evaluateAgentPrecision() {
  const checks = [];
  const record = (name, ok, detail = '') => checks.push({ name, ok, detail });

  // 1. Property-access TS callbacks + fast-check produce zero false TEST-PARKED / TEST-NO-ASSERTIONS.
  {
    const resolve = createResolver(new Set(['src/a.ts', 'test/a.test.ts']), { aliases: [], baseUrl: null });
    const src = analyzeFile('src/a.ts', 'export const fn = (x: number) => x + 1;\n', resolve);
    const tf = analyzeFile('test/a.test.ts', "import { it, expect } from 'vitest';\nimport fc from 'fast-check';\nimport { fn } from '../src/a';\nconst c = { ok: () => expect(fn(1)).toBe(2) };\nit('p', c.ok);\nit('fc', () => { fc.assert(fc.property(fc.integer(), (n) => fn(n) === n + 1)); });\n", resolve, { tests: true });
    const fs = deriveFindings(analyzeProject({ files: [src], testFiles: [{ ...tf, scan: tf.testScan }], coChanges: { changes: {} }, changes: {} }));
    record('clean-ts-callbacks-and-fast-check', !fs.some((f) => f.ruleId === 'TEST-PARKED' || f.ruleId === 'TEST-NO-ASSERTIONS'));
  }

  // 2. Zsh process substitution and extended glob parse with zero errors.
  {
    const errs = parseShell('f() {\n  [[ $1 == (#i)(http|https)://* ]] || return 1\n  cat =(print ok)\n}\n', { dialect: 'zsh' }).errors;
    record('clean-zsh-parse', errs.length === 0, JSON.stringify(errs));
  }

  // 3. Monorepo sibling roots alongside src/.
  {
    const roots = detectRoots(['package.json', 'src/a.ts', 'core/package.json', 'core/b.ts', 'mcp/tsconfig.json', 'mcp/c.ts'], {}, '{}');
    record('monorepo-roots', roots.includes('src') && roots.includes('core') && roots.includes('mcp'), roots.join(','));
  }

  // 4. Next.js 16 instant + route exports stay entry points.
  {
    const entries = nextEntryFiles(['package.json', 'src/app/api/x/route.ts'], new Map([['package.json', '{"dependencies":{"next":"16.0.0"}}']]));
    const resolve = createResolver(new Set(['src/app/api/x/route.ts', 'test/x.test.ts']), { aliases: [], baseUrl: null });
    const r = analyzeFile('src/app/api/x/route.ts', 'export const instant = true;\nexport async function GET() { return new Response("ok"); }\n', resolve);
    const tf = analyzeFile('test/x.test.ts', "import { test } from 'vitest';\nimport { GET } from '../src/app/api/x/route';\ntest('g', () => GET());\n", resolve, { tests: true });
    const fs = deriveFindings(analyzeProject({ files: [r], testFiles: [{ ...tf, scan: tf.testScan }], coChanges: { changes: {} }, changes: {} }, { frameworkExports: entries }));
    record('clean-next16-route-exports', !fs.some((f) => f.ruleId === 'EXPORT-TEST-ONLY' || f.ruleId === 'EXPORT-UNREFERENCED'));
  }

  // 5. Generated Prisma target suppresses false IMPORT-UNRESOLVED.
  {
    const prefixes = detectGeneratedTargets(new Map([['prisma/schema.prisma', 'generator c { output = "../src/generated/p" }']]));
    const files = [{ path: 'src/db.ts', imports: [{ target: null, specifier: './generated/p/index', unresolvedLocal: true, line: 1 }], edges: [{ target: null, specifier: './generated/p/index', unresolvedLocal: true, line: 1 }] }];
    markGeneratedEdges(files, prefixes, null);
    record('clean-generated-target', files[0].edges[0].unresolvedLocal === false && files[0].edges[0].generatedTarget === 'src/generated/p');
  }

  // 6. Seeded real defect (missing import name) stays in checkRules.
  {
    const resolve = createResolver(new Set(['src/a.ts', 'src/b.ts']), { aliases: [], baseUrl: null });
    const a = analyzeFile('src/a.ts', "import { missing } from './b';\nexport const x = missing;\n", resolve);
    const b = analyzeFile('src/b.ts', 'export const present = 1;\n', resolve);
    const fs = deriveFindings(analyzeProject({ files: [a, b], testFiles: [], coChanges: { changes: {} }, changes: {} }));
    record('detect-seeded-missing-name', fs.some((f) => f.ruleId === 'IMPORT-NAME-MISSING' && checkRules.has(f.ruleId)));
  }

  const passed = checks.filter((c) => c.ok).length;
  return { total: checks.length, passed, failed: checks.length - passed, rate: checks.length ? passed / checks.length : 1, checks };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = evaluateAgentPrecision();
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exitCode = result.failed ? 1 : 0;
}
