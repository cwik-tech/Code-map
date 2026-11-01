// Formats index headers and budgets the complete output without silently cutting a default query.
import { commandLine } from '../inspect.mjs';
import { estimatedTokens, limits } from './limits.mjs';

/** Selector and explicit store arguments for reproducible checks, refreshes and continuation commands. */
export function selection(index) {
  return [...(index.selector.worktree ? ['--worktree'] : ['--ref', index.selector.ref ?? 'HEAD']), ...(index.store ? ['--store', index.store] : [])];
}

/** A quoted index command that preserves the generation's selector and store. */
export const indexCommand = (index, args) => commandLine(['code-map', 'index', ...args, ...selection(index)]);

/** Header fields are also the JSON header schema. History always carries its own commit. */
export function headerOf(index, title, tokens = 0) {
  return { title: `Code-map index, ${title}`, updated: index.updated, commit: index.inputs.sha, branches: index.branches,
    worktree: index.inputs.worktree ? { entries: index.inputs.worktree.entries, digest: index.inputs.worktree.digest } : null,
    version: index.inputs.analyzer.version, analyzer: index.inputs.analyzer.source, historyCommit: index.historyCommit,
    estimatedTokens: tokens, check: indexCommand(index, ['check']) };
}

/** The human header includes the update time, code identity, analyzer digest and freshness command. */
export function headerText(header) {
  const local = new Date(header.updated).toLocaleString('sv-SE', { hour12: false });
  const changes = header.worktree?.entries ? `${header.worktree.entries} files, digest ${header.worktree.digest?.slice(0, 8)}` : 'clean';
  return `${header.title}\nUpdated: ${local} (local time)\nCode: commit ${header.commit.slice(0, 8)} on ${header.branches || 'detached'}, uncommitted changes: ${changes}\n`
    + `Code-map: ${header.version}, analyzer ${header.analyzer.slice(0, 8)}\nHistory: commit ${header.historyCommit.slice(0, 8)}\nSize: about ${header.estimatedTokens} tokens (estimate)\nBefore you trust this index, run: ${header.check}\n`;
}

/** Renders every field of a lookup record, including uncertainty labels. */
export function itemText(item) {
  if (typeof item === 'string') return item;
  if (Array.isArray(item.calls) && typeof item.channel === 'string') {
    const processes = [...new Set(item.calls.map((call) => call.process))];
    return [`channel: ${item.channel} (${item.match})`, ...processes.flatMap((process) => [`Process: ${process}`,
      ...item.calls.filter((call) => call.process === process).map((call) => `${call.path}:${call.line} ${call.kind} ${call.direction}${call.wrapper ? ` wrapper ${call.wrapper}` : ''}`)]),
    `Leads: ${item.leads.join(', ') || '(none)'}`].join('\n');
  }
  return Object.entries(item).filter(([, value]) => value !== undefined).map(([key, value]) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return `${key}: ${text}`;
  }).join('\n');
}

/** Produces one complete output. The estimate covers the header and continuation in either format. */
export function renderOutput(index, title, items, args, options = {}) {
  const offset = integer(options.offset, 0, '--offset'), budget = integer(options.budget, null, '--budget');
  const remaining = items.slice(offset);
  const render = (count) => {
    const omitted = remaining.length - count, next = omitted ? indexCommand(index, [...args, '--offset', String(offset + count),
      ...(budget === null ? [] : ['--budget', String(budget)]), ...(options.json ? ['--json'] : [])]) : null;
    const header = headerOf(index, title), selected = remaining.slice(0, count);
    const print = () => options.json ? JSON.stringify({ header, items: selected, offset, omitted, next }) + '\n'
      : headerText(header) + '\n' + selected.map(itemText).join('\n\n') + (omitted ? `\n\n${omitted} items left out. Next: ${next}` : '') + '\n';
    let output = print();
    for (let turn = 0; turn < 4; turn++) { header.estimatedTokens = estimatedTokens(output); output = print(); }
    return output;
  };
  if (budget === null) return render(remaining.length);
  const needed = Math.max(limits.minimumBudget, estimatedTokens(render(Math.min(1, remaining.length))));
  if (budget < needed) throw new Error(`--budget needs at least ${needed} estimated tokens for this page (minimum ${needed}).`);
  let count = 0, output = render(0);
  while (count < remaining.length) {
    const candidate = render(count + 1);
    if (estimatedTokens(candidate) > budget) break;
    output = candidate; count++;
  }
  return output;
}

/** Parses nonnegative safe integer options without accepting fractions or signs. */
export function integer(value, fallback, name) {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`${name} must be a nonnegative whole number.`);
  return Number(value);
}
