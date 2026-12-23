// Compares content inputs independently of commits and retains the separate history provenance.
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { analysisInputs, canonical, changedInputs } from '../inputs.mjs';
import { sourceReader } from '../git.mjs';
import { selectRef } from '../build.mjs';
import { envTemplates } from '../frameworks/env.mjs';
import { boundedInputs } from '../contracts/inputs.mjs';
import { terraformConfig, terraformPath } from '../terraform.mjs';
import { isCode } from '../project.mjs';

/** A deterministic digest for index content and manifests. */
export const digest = (value) => createHash('sha256').update(value).digest('hex');

/** Lists content hashes for every input used by the index, including routes outside roots. */
export function indexInputs(repository, config, options) {
  const ref = selectRef(repository, config, options), reader = sourceReader(repository, ref);
  const base = analysisInputs(repository, config, { ...options, types: false }, ref);
  const excluded = new Set([config.testLabels, config.coverage, '.code-map-triage.json']);
  const paths = [...new Set(reader.list())].filter((path) => {
    if (excluded.has(path) || path.startsWith('.code-map/index/')) return false;
    return path !== '.code-map.json';
  }).sort();
  const terraform = new Map(boundedInputs(paths, reader, terraformPath, (_, text) => ({ hash: digest(text) }))
    .map((item) => [item.path, item.hash ?? item.reason]));
  const readsContent = (path) => {
    if (terraformConfig(path)) return false;
    if (path === config.descriptions) return true;
    if (envTemplates.includes(posix.basename(path))) return true;
    if (/(^|\/)\.env(?:\.|$)/.test(path)) return false;
    // HTML pages count by content, because their module scripts are entry points (collect.mjs).
    // Rust, Cargo and Tauri files count by content for navigation-only indexing.
    return isCode(path) || /\.(?:pyi?|rs|jsonc?|prisma|sql|toml|ini|cfg|html?)$/.test(path)
      || /(?:^|\/)(?:requirements[^/]*\.txt|uv\.lock|poetry\.lock|Pipfile(?:\.lock)?|[^/]*lock[^/]*|Cargo\.toml|tauri\.conf\.json)$/.test(path);
  };
  const stats = reader.stat(paths), texts = reader.read(paths.filter((path) => readsContent(path) && (!stats.get(path)?.link || !envTemplates.includes(posix.basename(path)))));
  const { coverage, testLabels, typeCheck, typeBudgetMs, out, history, ...settings } = config;
  const configDigest = digest(canonical(settings));
  // A virtual settings entry gives absent/default settings the same identity as an output-only configuration file.
  // Unread contents still contribute their path: a new asset can resolve an import without a source edit.
  const content = [...paths.map((path) => ({ path, digest: terraform.get(path) ?? digest(texts.get(path) ?? (readsContent(path) ? 'symlink: not followed' : 'present')) })),
    { path: '.code-map.json', digest: configDigest }].sort((a, b) => a.path.localeCompare(b.path));
  return { content, config: configDigest, analyzer: base.analyzer, installed: base.installed,
    python: base.python ?? null, pythonPackaging: base.pythonPackaging ?? null,
    history: base.history, sha: base.sha, selector: base.selector, worktree: base.worktree };
}

/** Structural changes exclude commit provenance, coverage, labels, types and the base branch. */
export function inputChanges(before, after) {
  const kinds = changedInputs(before, after).filter((kind) => ['config', 'installed', 'analyzer', 'environment'].includes(kind));
  if (canonical(before.content) !== canonical(after.content)) kinds.push('content');
  if (canonical(before.pythonPackaging) !== canonical(after.pythonPackaging)) kinds.push('python-packaging');
  return kinds;
}
