// Compact, diff-scoped `code-map check` command for AI agents: surfaces only high-confidence new issues,
// likely call-site breaks, and affected test files (direct, transitive, E2E route candidates, declared boundaries).
import { compareApi } from './api-compare.mjs';
import { compareFindings, comparability } from './compare.mjs';
import { checkRules } from './findings.mjs';
import { git, sourceReader } from './git.mjs';
import { callSites } from './impact/calls.mjs';
import { changeImpact, removedImports } from './impact/reach.mjs';
import { checkStore, commandLine, comparisonOf, ensure } from './inspect.mjs';
import { devFile } from './packages/imports.mjs';
import { isTest } from './project.mjs';
import { storeLocation } from './store.mjs';
import { changedFiles } from './verify-change.mjs';

const allowedOptions = new Set(['base', 'worktree', 'ref', 'file', 'budget', 'json', 'compact', 'no-cache', 'store', 'port']);
const severityRank = { high: 0, medium: 1, low: 2 };
const estimatedTokens = (text) => Math.ceil(Buffer.byteLength(text, 'utf8') / 4);

function validateOptions(options, words) {
  if (words.length) throw new Error(`check takes no positional arguments: ${words.join(' ')}.`);
  const extra = Object.entries(options).filter(([key, value]) => !allowedOptions.has(key) && value !== undefined && value !== false);
  if (extra.length) throw new Error(`Unsupported check options: ${extra.map(([key]) => `--${key}`).join(', ')}.`);
  if (options.worktree && options.ref !== undefined) throw new Error('Use either --worktree or --ref.');
  if (options.ref !== undefined && (options.ref.startsWith('-') || !options.ref)) throw new Error('--ref must name a commit, branch or tag.');
  if (options.base !== undefined && (options.base === 'worktree' || options.base.startsWith('-') || !options.base)) throw new Error('--base must name a commit, branch or tag.');
  if (options.budget !== undefined && (!/^\d+$/.test(options.budget) || !Number.isSafeInteger(Number(options.budget)))) throw new Error('--budget must be a nonnegative whole number.');
}

function resolveCommit(repository, ref) {
  try { return git(repository, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim(); }
  catch { return null; }
}

/** Auto-selects HEAD (dirty worktree), merge-base with baseBranch, or HEAD~1 when --base is omitted. */
function autoSelectBase(repository, head, explicitBase) {
  if (explicitBase !== undefined) {
    const sha = resolveCommit(repository, explicitBase);
    if (!sha) throw new Error(`The base "${explicitBase}" is not a commit in this repository.`);
    return { ref: explicitBase, sha };
  }
  const headSha = head.stored.data.sha;
  if (head.inputs.selector.worktree && (head.inputs.worktree?.entries ?? 0) > 0) return { ref: 'HEAD', sha: headSha };
  const branchSha = head.inputs.baseBranch?.sha;
  if (branchSha) {
    try {
      const fork = git(repository, ['merge-base', branchSha, headSha]).trim();
      if (fork && fork !== headSha) return { ref: head.inputs.baseBranch.name, sha: fork };
    } catch { /* fall through */ }
  }
  const parent = resolveCommit(repository, `${headSha}~1`);
  return parent ? { ref: 'HEAD~1', sha: parent } : null;
}

function isProdEnvFinding(finding) {
  if (finding.ruleId !== 'ENV-UNDECLARED') return true;
  const path = finding.location?.path ?? '';
  return !isTest(path) && !devFile.test(path);
}

function formatIssue(item) {
  return {
    id: item.id,
    ruleId: item.ruleId,
    severity: item.severity,
    path: item.location?.path ?? '',
    line: item.location?.line ?? null,
    text: item.text,
  };
}

function collectTestsToRun(headAnalysis, changedPaths, impact) {
  const helperSet = new Set((headAnalysis.tests?.testFiles ?? []).filter((tf) => tf.kind === 'helper').map((tf) => tf.path));
  const byPath = new Map();
  const add = (path, reason) => {
    if (!path || helperSet.has(path)) return;
    if (!byPath.has(path)) byPath.set(path, { path, reasons: [] });
    if (!byPath.get(path).reasons.includes(reason)) byPath.get(path).reasons.push(reason);
  };
  const runnable = (impact?.tests ?? []).filter((t) => !helperSet.has(t.path));
  const direct = runnable.filter((t) => t.depth === 0 || t.depth === 1 || (t.depth === 2 && helperSet.has(t.imports)));
  for (const t of direct) add(t.path, t.depth === 0 ? 'changed' : 'direct');
  if (!direct.length) {
    for (const t of runnable.slice(0, 12)) add(t.path, 'transitive');
  }
  const changedSet = new Set(changedPaths);
  for (const link of headAnalysis.frameworks?.nextjs?.e2eLinks ?? []) {
    if (changedSet.has(link.routePath)) add(link.testPath, 'e2e-route');
  }
  for (const entry of headAnalysis.frameworks?.boundaries?.entries ?? []) {
    if (changedSet.has(entry.path)) for (const testPath of entry.tests ?? []) add(testPath, 'declared-boundary');
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** Runs a compact diff-scoped check and returns structured results. */
export function runCheck(repository, config, options = {}, words = []) {
  validateOptions(options, words);
  const location = storeLocation(options.store);
  checkStore(repository, config, options, location);
  const command = (args) => commandLine(['code-map', ...args, ...(location.explicit ? ['--store', location.root] : [])]);
  const headOpts = { ...options, worktree: options.worktree || options.ref === undefined, file: undefined, change: undefined };
  const head = ensure(repository, config, headOpts, location);
  const baseChoice = autoSelectBase(repository, head, options.base);
  const fileFilter = options.file?.length ? new Set(options.file) : null;

  let base = null, comp = null, changed = [], changedTestPaths = new Set(), callBreaks = [], impact = null;
  const headAnalysis = head.stored.data.analysis;
  const headFindings = head.stored.findings;

  if (baseChoice) {
    base = ensure(repository, config, { ...options, worktree: false, ref: baseChoice.sha, file: undefined, change: undefined }, location);
    const freshness = { state: 'current', changed: [] };
    comp = comparisonOf(head.stored, base.stored, freshness, base.reused, command);
    const diff = changedFiles(repository, base.stored.data.sha, headOpts.worktree ? null : head.stored.data.sha);
    changed = diff.files.filter((f) => f.status !== 'D' && (!fileFilter || fileFilter.has(f.path))).map((f) => f.path);
    const testPathSet = new Set((headAnalysis.tests?.testFiles ?? []).map((t) => t.path));
    changedTestPaths = new Set(changed.filter((p) => isTest(p) || testPathSet.has(p)));

    const verdict = comparability(base.stored, head.stored);
    const oldPaths = diff.files.filter((f) => f.status === 'D').map((f) => f.path);
    const removed = removedImports(base.stored.data.analysis, headAnalysis, oldPaths, comp.renames);
    impact = changeImpact(headAnalysis, changed, undefined, removed);

    const api = compareApi(base.stored, head.stored, { renames: comp.renames, complete: comp.complete, state: verdict.state, reasons: verdict.reasons });
    if (api.state === 'COMPARABLE') {
      const consumerPaths = [...new Set(api.items.filter((i) => i.status === 'CHANGED').flatMap((i) => (i.consumers?.items ?? []).map((c) => c.path)))];
      const reader = sourceReader(repository, headOpts.worktree ? null : head.stored.data.sha);
      const texts = consumerPaths.length ? reader.read(consumerPaths) : new Map();
      const sites = callSites(api.items, head.stored, texts);
      callBreaks = sites.sites.filter((s) => s.likelyBreak).map((s) => ({
        path: s.path,
        line: s.line,
        exportPath: s.export.path,
        exportName: s.export.name,
        args: s.args,
        arity: s.arity,
      }));
    }
  } else {
    changed = fileFilter ? [...fileFilter].sort() : headAnalysis.files.map((f) => f.path);
    const testPathSet = new Set((headAnalysis.tests?.testFiles ?? []).map((t) => t.path));
    changedTestPaths = new Set(changed.filter((p) => isTest(p) || testPathSet.has(p)));
    impact = changeImpact(headAnalysis, changed);
  }

  const statuses = comp?.result?.statuses ?? null;
  const isNew = (finding) => statuses ? statuses[finding.id]?.baseline === 'NEW' : (!fileFilter || finding.paths.some((p) => fileFilter.has(p)));
  const isActionable = (finding) => {
    if (!isNew(finding)) return false;
    if (fileFilter && !finding.paths.some((p) => fileFilter.has(p))) return false;
    if (finding.ruleId === 'TEST-NO-ASSERTIONS') return changedTestPaths.has(finding.location?.path);
    if (finding.ruleId === 'PACKAGE-UNDECLARED' && finding.facts?.typeOnly && finding.facts?.typesDeclared) return false;
    if (!checkRules.has(finding.ruleId)) return false;
    return isProdEnvFinding(finding);
  };

  const issues = headFindings.filter(isActionable).sort((a, b) => severityRank[a.severity] - severityRank[b.severity] || a.location.path.localeCompare(b.location.path) || (a.location.line ?? 0) - (b.location.line ?? 0)).map(formatIssue);
  const filteredCount = headFindings.length - issues.length;
  const testsToRun = collectTestsToRun(headAnalysis, changed, impact);
  const inspectCommand = base
    ? command(['inspect', '--analysis', head.stored.id, '--base-analysis', base.stored.id, '--findings'])
    : command(['inspect', '--analysis', head.stored.id, '--findings']);

  return {
    reportType: 'code-map-check',
    status: issues.length || callBreaks.length ? 'ACTION_NEEDED' : 'CLEAN',
    base: base ? { ref: baseChoice.ref, sha: base.stored.data.sha.slice(0, 10), id: base.stored.id } : null,
    head: { ref: headOpts.worktree ? 'worktree' : options.ref, sha: head.stored.data.sha.slice(0, 10), id: head.stored.id },
    changedFiles: changed,
    issues,
    callBreaks,
    testsToRun,
    filteredCount,
    inspectCommand,
  };
}

/** Formats a `code-map check` report as compact text within an optional token budget. */
export function formatCheckText(report, budget = null) {
  const lines = [
    `Status: ${report.status}`,
    `Scope: ${report.base ? `${report.base.ref} (${report.base.sha}) -> ` : ''}${report.head.ref} (${report.head.sha}), ${report.changedFiles.length} changed file${report.changedFiles.length === 1 ? '' : 's'}`,
  ];
  if (report.issues.length) {
    lines.push(`Actionable issues (${report.issues.length}):`);
    for (const item of report.issues) {
      const loc = item.line ? `${item.path}:${item.line}` : item.path;
      lines.push(`- [${item.severity}] ${item.ruleId} ${loc}: ${item.text}`);
    }
  } else {
    lines.push('Actionable issues: none');
  }
  if (report.callBreaks.length) {
    lines.push(`Likely broken call sites (${report.callBreaks.length}):`);
    for (const cb of report.callBreaks) {
      const range = cb.arity ? `${cb.arity.min}..${cb.arity.max ?? '*'}` : 'unknown';
      lines.push(`- ${cb.path}:${cb.line} -> ${cb.exportName} (${cb.exportPath}), got ${cb.args} args, expected ${range}`);
    }
  }
  if (report.testsToRun.length) {
    lines.push(`Tests to run (${report.testsToRun.length}):`);
    for (const t of report.testsToRun) lines.push(`- ${t.path} (${t.reasons.join(', ')})`);
  }
  lines.push(`Filtered leads: ${report.filteredCount} heuristic or existing leads omitted (${report.inspectCommand})`);
  let text = lines.join('\n') + '\n';
  if (budget !== null && estimatedTokens(text) > budget) {
    const keep = [lines[0], lines[1]];
    let remaining = 0;
    for (const line of lines.slice(2, -1)) {
      if (estimatedTokens([...keep, line, lines.at(-1)].join('\n') + '\n') <= budget) keep.push(line);
      else remaining++;
    }
    if (remaining) keep.push(`(${remaining} lines omitted for --budget ${budget}; use --json for full output)`);
    keep.push(lines.at(-1));
    text = keep.join('\n') + '\n';
  }
  return text;
}

/** CLI entry point for `code-map check`. */
export function checkWork(repository, config, options, words) {
  try {
    const report = runCheck(repository, config, options, words);
    const budget = options.budget !== undefined ? Number(options.budget) : null;
    process.stdout.write(options.json ? JSON.stringify(report, null, options.compact ? 0 : 2) + '\n' : formatCheckText(report, budget));
  } catch (error) {
    process.stderr.write(`code-map check: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
