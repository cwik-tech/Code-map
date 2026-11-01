// Merges repository hooks and the shared AGENTS block without changing user-level files or existing Git hooks.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { git } from '../git.mjs';
import { commandLine, isInside, protectedFolderOf, realPath } from '../inspect.mjs';
import { agentsBlock } from './agents-block.mjs';
import { hookRunnerSource } from './hook-runner.mjs';
import { limits } from './limits.mjs';
import { selection } from './format.mjs';

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const start = '<!-- code-map:index:start -->', end = '<!-- code-map:index:end -->';

/** Computes the new AGENTS text and refuses incomplete or duplicate marker pairs. */
export function mergeAgents(text) {
  const markers = [];
  let offset = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.replace(/\r$/, '').trim();
    if (trimmed === start || trimmed === end) markers.push({ kind: trimmed, start: offset, end: offset + line.length });
    offset += line.length + 1;
  }
  if (!markers.length) {
    const finalLine = text.endsWith('\n') ? text.slice(0, -1).split('\n').at(-1).replace(/\r$/, '').trim() : null;
    const separator = !text || finalLine === '' ? '' : text.endsWith('\n') ? '\n' : '\n\n';
    return text + separator + agentsBlock + '\n';
  }
  const [first, last] = markers;
  if (markers.length !== 2 || first.kind !== start || last.kind !== end) {
    throw new Error('AGENTS.md has incomplete or repeated code-map index markers. Repair the markers before installing hooks.');
  }
  return text.slice(0, first.start) + agentsBlock + text.slice(last.end);
}

function mergeHooks(text, entries) {
  const value = text ? JSON.parse(text) : {};
  if (!object(value) || value.hooks !== undefined && !object(value.hooks)) throw new Error('Hook settings must contain an object with an optional hooks object.');
  const hooks = { ...value.hooks };
  for (const [event, command] of Object.entries(entries)) {
    const groups = hooks[event] ?? [];
    if (!Array.isArray(groups) || !groups.every((group) => object(group) && Array.isArray(group.hooks))) throw new Error(`Invalid ${event} hook list. Existing settings were not changed.`);
    const found = groups.some((group) => group.hooks.some((hook) => object(hook) && hook.type === 'command' && hook.command === command));
    hooks[event] = found ? groups : [...groups, { hooks: [{ type: 'command', command, timeout: Math.ceil(limits.hookTimeoutMs / 1000) + 2 }] }];
  }
  return JSON.stringify({ ...value, hooks }, null, 2) + '\n';
}

function put(path, text, mode) {
  if (existsSync(path) && readFileSync(path, 'utf8') === text) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  if (mode) chmodSync(path, mode);
}

/** Installs only inside the repository and its Git folders. Every fallback prints the exact entries to add. */
export function installHooks(repository, index) {
  const messages = [], plans = [];
  const safe = (path) => isInside(realPath(repository), realPath(path));
  const plan = (path, build) => {
    if (!safe(path)) { messages.push(`Outside the repository: print instead of writing ${path}.`); return false; }
    plans.push([path, build(existsSync(path) ? readFileSync(path, 'utf8') : '')]);
    return true;
  };
  const runner = join(repository, '.code-map/index-hook.mjs');
  const script = '"$(git rev-parse --show-toplevel)/.code-map/index-hook.mjs"';
  const suffix = ' 2>/dev/null || printf "code-map index hook: Node or runner unavailable\\n"';
  // Commands start from the Git root, even when the agent starts in a subfolder.
  const command = (args) => `node ${script} ${commandLine(['code-map', 'index', ...args, ...selection(index)])}${suffix}`;
  const entries = { SessionStart: command(['brief']), Stop: command([]) };
  const print = (name) => messages.push(`${name}: ${JSON.stringify({ hooks: Object.fromEntries(Object.entries(entries).map(([event, cmd]) => [event, [{ hooks: [{ type: 'command', command: cmd, timeout: Math.ceil(limits.hookTimeoutMs / 1000) + 2 }] }]])) })}`);
  if (!plan(runner, () => hookRunnerSource())) throw new Error('The hook runner resolves outside the repository.');
  if (!plan(join(repository, 'AGENTS.md'), mergeAgents)) messages.push(agentsBlock);
  if (!plan(join(repository, '.claude/settings.json'), (text) => mergeHooks(text, entries))) print('Claude entries');
  // Codex 0.166.0 discovers project hooks and injects successful SessionStart stdout. The notes retain source evidence.
  if (!plan(join(repository, '.codex/hooks.json'), (text) => mergeHooks(text, entries))) print('Entries for ~/.codex/hooks.json');
  const hooks = resolve(repository, git(repository, ['rev-parse', '--git-path', 'hooks']).trim()), hook = join(hooks, 'pre-commit');
  const preCommit = `#!/bin/sh\n${entries.Stop}\nexit 0\n`;
  if (protectedFolderOf(repository, hook) === null) messages.push(`Git hook outside the repository and its Git folders. Print instead of writing:\n${preCommit}`);
  else if (existsSync(hook) && readFileSync(hook, 'utf8') !== preCommit) messages.push(`Keep the existing pre-commit hook. Add this line without changing its exit behavior:\n${entries.Stop}`);
  else plans.push([hook, preCommit, 0o755]);
  for (const [path, text, mode] of plans) put(path, text, mode);
  return ['Repository hooks installed. Trust the new project hook definitions in Codex before use.', ...messages];
}
