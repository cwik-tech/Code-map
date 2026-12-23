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

/** The local date and time of an ISO time, in the one form that the brief header and the check line both show. */
export const localTime = (iso) => `${new Date(iso).toLocaleString('sv-SE', { hour12: false })} (local time)`;

/** The human header includes the update time, code identity, analyzer digest and freshness command. */
export function headerText(header) {
  const local = localTime(header.updated);
  const changes = header.worktree?.entries ? `${header.worktree.entries} files, digest ${header.worktree.digest?.slice(0, 8)}` : 'clean';
  return `${header.title}\nUpdated: ${local}\nCode: commit ${header.commit.slice(0, 8)} on ${header.branches || 'detached'}, uncommitted changes: ${changes}\n`
    + `Code-map: ${header.version}, analyzer ${header.analyzer.slice(0, 8)}\nHistory: commit ${header.historyCommit.slice(0, 8)}\nSize: about ${header.estimatedTokens} tokens (estimate)\nBefore you trust this index, run: ${header.check}\n`;
}

const list = (values) => values.length ? values.join(', ') : '(none)';
const counted = (label, values) => `${label} (${values.length}): ${list(values)}`;
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** Plain text without JSON quotes: value lists are joined, and each record of a record list gets its own line. */
function plain(value) {
  if (value === null || value === undefined) return 'none';
  if (Array.isArray(value)) return value.every((item) => item === null || typeof item !== 'object') ? list(value.map(plain)) : value.map((item) => `\n  - ${plain(item)}`).join('');
  if (typeof value === 'object') return Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => `${key} ${plain(item)}`).join('; ');
  return String(value);
}

/** One line for each file of a folder, so the detail grows by about one line per file. */
function folderText(item) {
  const marks = [...item.marks, ...(item.purpose === 'no purpose' ? ['no purpose'] : [])];
  const facts = [...(['typescript', 'javascript'].includes(item.language) ? [] : [item.language]), `${item.lines} lines`, `about ${item.estimatedTokens} tokens`,
    plural(item.importers, 'importer'), plural(item.directTests, 'direct test')];
  return [`${item.path} (${facts.join(', ')})${marks.length ? ` [${marks.join(', ')}]` : ''}`,
    ...(item.purpose === 'no purpose' ? [] : [`  Purpose: ${item.purpose}`]), ...(item.exports.length ? [`  Exports: ${item.exports.join(', ')}`] : [])].join('\n');
}

/** One line for each export, with "no doc" for an export without a doc comment. */
function fileText(item) {
  if (item.role === 'template') return `${item.path} (template)\nNote: ${item.note}`;
  if ((item.role === 'test' || item.role === 'helper') && !Array.isArray(item.exports)) {
    return `${item.path} (${item.language}, ${item.role}, ${item.lines} lines, ${item.bytes} bytes, about ${item.estimatedTokens} tokens)\nFramework: ${item.framework ?? 'unknown'}; kind: ${item.kind ?? item.role}; cases: ${item.cases ?? 0}`;
  }
  if (!Array.isArray(item.exports)) return [item.path, `Scripts: ${list(item.scripts ?? [])}`, `Models: ${list((item.models ?? []).map((model) => `${model.name} (${model.kind}, ${model.state})`))}`].join('\n');
  const undocumented = item.exports.filter((exp) => exp.documented === false).length;
  return [`${item.path} (${item.language}, ${item.lines} lines, ${item.bytes} bytes, about ${item.estimatedTokens} tokens)`, `Purpose: ${item.purpose}`,
    `Exports (${item.exports.length}, ${undocumented} without a doc comment):`,
    ...item.exports.map((exp) => `  ${exp.name}, ${exp.category}, line ${exp.line ?? 'UNKNOWN'}, ${plural(exp.consumers, 'consumer')}${exp.documented === false ? ', no doc' : ''}: ${exp.signature}`),
    counted('Imports', item.imports), counted('Importers', item.importers),
    `Tests: ${item.directTests.length} direct${item.directTests.length ? ` (${item.directTests.join(', ')})` : ''}, ${item.transitiveTests} transitive`,
    `History (commit ${item.historyCommit.slice(0, 8)}): ${plural(item.commits, 'commit')}; recent: ${item.recentChanges.map((change) => `${change.sha} ${change.date.slice(0, 10)} ${change.subject}`).join('; ') || '(none)'}`,
    `Changes together with: ${item.coChanges.map((change) => `${change.path} (${change.shared})`).join(', ') || '(none)'}`, `Environment: ${list(item.environmentNames)}`].join('\n');
}

/** A definition line, then the signature and the users of an exported name. A local name has neither. */
function symbolText(item) {
  if (!item.exported) return `${item.name}: local ${item.kind}, ${item.path}:${item.line}${item.end ? `-${item.end}` : ''} (no signature or users for a local name)`;
  const origin = item.declaredIn && item.declaredIn !== item.path ? `, declared in ${item.declaredIn} as ${item.declaredName}` : '';
  return [`${item.name}: exported ${item.kind}, ${item.path}:${item.line ?? 'UNKNOWN'}${origin}${item.declarationState ? `, declaration ${item.declarationState}` : ''}${item.documented === false ? ', no doc' : ''}`,
    `  Signature: ${item.signature}`, `  ${counted('Source users', item.sourceUsers)}`, `  ${counted('Test users', item.testUsers)}`].join('\n');
}

/** Renders every field of a lookup record as plain text, including uncertainty labels. */
export function itemText(item, kind = '') {
  if (typeof item === 'string') return item;
  if (Array.isArray(item.calls) && typeof item.channel === 'string') {
    const processes = [...new Set(item.calls.map((call) => call.process))];
    return [`channel: ${item.channel} (${item.match})`, ...processes.flatMap((process) => [`Process: ${process}`,
      ...item.calls.filter((call) => call.process === process).map((call) => `${call.path}:${call.line} ${call.kind} ${call.direction}${call.wrapper ? ` wrapper ${call.wrapper}` : ''}`)]),
    `Leads: ${item.leads.join(', ') || '(none)'}`].join('\n');
  }
  if (kind === 'callers' && Array.isArray(item.sourceCallers)) {
    const fmt = (entry) => `${entry.path}${entry.line ? `:${entry.line}` : ''} (${entry.name}, ${entry.kind})`;
    return [`${item.name}: ${item.kind} in ${item.path}:${item.line ?? 'UNKNOWN'} (${item.language})`,
      counted('  Source callers', item.sourceCallers.map(fmt)),
      counted('  Test callers', item.testCallers.map(fmt)),
      `  Note: ${item.note}`].join('\n');
  }
  if (kind === 'folder' && Array.isArray(item.marks)) return folderText(item);
  if (kind === 'file' && typeof item.path === 'string') return fileText(item);
  if (kind === 'symbol' && typeof item.name === 'string') return symbolText(item);
  return Object.entries(item).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}: ${plain(value)}`).join('\n');
}

/** Produces one complete output. The estimate covers the header and continuation in either format. */
export function renderOutput(index, title, items, args, options = {}) {
  const offset = integer(options.offset, 0, '--offset'), budget = integer(options.budget, null, '--budget');
  const remaining = items.slice(offset);
  const render = (count) => {
    const omitted = remaining.length - count, next = omitted ? indexCommand(index, [...args, '--offset', String(offset + count),
      ...(budget === null ? [] : ['--budget', String(budget)]), ...(options.json ? ['--json'] : [])]) : null;
    const header = headerOf(index, title), selected = remaining.slice(0, count), kind = title.split(' ')[0];
    const print = () => options.json ? JSON.stringify({ header, items: selected, offset, omitted, next }) + '\n'
      : headerText(header) + '\n' + selected.map((item) => itemText(item, kind)).join(kind === 'folder' ? '\n' : '\n\n') + (omitted ? `\n\n${omitted} items left out. Next: ${next}` : '') + '\n';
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
