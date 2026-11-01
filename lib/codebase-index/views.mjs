// Produces compact brief, folder, file and symbol records from one immutable index snapshot.
import { posix } from 'node:path';
import { limits } from './limits.mjs';

const sideOf = (index, path) => index.frameworks.nextjs?.modules.find((item) => item.path === path)?.side ?? 'not classified';
const purpose = (value) => typeof value === 'string' ? value : value?.summary ?? 'no purpose';

/** Entry points rank first, then importer counts, with paths as the stable tie breaker. */
export function rankedFiles(index) {
  const entries = new Set(index.entries.map((item) => item.path));
  return [...index.files].sort((a, b) => Number(entries.has(b.path)) - Number(entries.has(a.path))
    || b.importers.length - a.importers.length || a.path.localeCompare(b.path));
}

/** Lists only direct children. Names, never signatures, appear in a folder detail. */
export function folderItems(index, path) {
  const folder = posix.normalize(path).replace(/\/$/, '') || '.';
  return rankedFiles(index).filter((file) => posix.dirname(file.path) === folder).map((file) => ({ path: file.path,
    purpose: file.purpose, language: file.language, lines: file.lines, estimatedTokens: file.tokens,
    exports: file.exports.map((item) => item.name), importers: file.importers.length, directTests: file.tests.direct.length,
    marks: [...(index.entries.some((item) => item.path === file.path) ? ['entry point'] : []), ...(index.orphans.includes(file.path) ? ['orphan'] : []),
      ...(index.frameworks.nextjs?.detected ? [sideOf(index, file.path)] : [])] }));
}

/** Provides file facts with signatures and separately labelled history provenance. */
export function fileItems(index, path) {
  const file = index.files.find((item) => item.path === posix.normalize(path));
  if (!file) {
    const scripts = index.scripts.filter((item) => item.path === path).map((item) => item.name);
    const models = (index.schemas?.entities ?? []).filter((item) => item.path === path).map(({ name, kind, state }) => ({ name, kind, state }));
    return scripts.length || models.length ? [{ path, scripts, models }] : ['not found; UNKNOWN: search the code.'];
  }
  return [{ path: file.path, purpose: file.purpose, language: file.language, lines: file.lines, bytes: file.bytes,
    estimatedTokens: file.tokens, exports: file.exports.map(({ name, category, line, consumers, signature, documented }) => ({ name, category, line, consumers: consumers.length, signature, documented })),
    undocumentedExports: file.exports.filter((item) => item.documented === false).map((item) => item.name),
    imports: [...new Set(file.imports.map((item) => item.target ?? item.specifier ?? 'UNKNOWN'))], importers: file.importers,
    directTests: file.tests.direct, transitiveTests: file.tests.transitive.length,
    historyCommit: index.historyCommit, commits: file.commits,
    recentChanges: index.changes?.commits.filter((item) => item.files.includes(file.path)).map(({ sha, date, subject }) => ({ sha, date, subject })) ?? [],
    coChanges: file.coChanges, environmentNames: [...new Set((index.frameworks.env?.reads ?? []).filter((item) => item.path === file.path).map((item) => item.name ?? 'UNKNOWN'))] }];
}

/** Exact, case-sensitive names include aliases, default and qualified local names such as Class.method. */
export function symbolItems(index, name) {
  const tests = new Set(index.files.flatMap((file) => [...file.tests.direct, ...file.tests.transitive]));
  const results = index.names.filter((item) => item.name === name).map((item) => {
    if (!item.exported) return item;
    const { consumers, ...definition } = item;
    return { ...definition, sourceUsers: consumers.filter((path) => !tests.has(path)), testUsers: consumers.filter((path) => tests.has(path)) };
  });
  return results.length ? results : ['not found; UNKNOWN: search the code.'];
}

/** Keeps brief lists bounded and states both the omitted count and a lookup command. */
export function briefItems(index) {
  const files = index.files, folders = [...new Set(files.map((file) => posix.dirname(file.path)))].sort();
  const exports = files.flatMap((file) => file.exports), frameworks = [];
  if (index.frameworks.nextjs?.detected) frameworks.push('Next.js');
  if (index.frameworks.electron?.detected) frameworks.push('Electron');
  const items = [`${index.project}: ${[...new Set(files.map((file) => file.language))].join(', ')}; ${frameworks.join(', ') || 'no detected framework'}; ${files.length} source files, ${index.tests} test files, ${folders.length} folders, ${exports.length} exports.`,
    `Annotations: ${files.filter((file) => file.purposeSource === 'missing').length} files without a purpose; ${exports.filter((item) => item.documented === false).length} exports without a doc comment.`];
  if (index.python?.state === 'UNKNOWN') items.push('Python facts are not available: no usable Python interpreter.');
  // One Markdown table in one item. The Purpose column appears only when at least one folder has a purpose.
  const withPurpose = folders.some((folder) => purpose(index.folders[folder]) !== 'no purpose'), cell = (text) => text.replace(/\|/g, '\\|');
  const rows = folders.map((folder) => {
    const children = files.filter((file) => posix.dirname(file.path) === folder), largest = [...children].sort((a, b) => b.lines - a.lines)[0];
    return `| ${cell(folder)} | ${children.length} | ${children.reduce((sum, file) => sum + file.lines, 0)} | ${cell(posix.basename(largest.path))} (${largest.lines}) |${withPurpose ? ` ${cell(purpose(index.folders[folder]))} |` : ''}`;
  });
  items.push([`| Folder | Files | Total lines | Largest file (lines) |${withPurpose ? ' Purpose |' : ''}`, `| --- | ---: | ---: | --- |${withPurpose ? ' --- |' : ''}`, ...rows].join('\n'));
  const add = (title, values, limit, command) => {
    items.push(`${title}: ${values.slice(0, limit).join('; ') || '(none)'}${values.length > limit ? `; ${values.length - limit} left out; use ${command}` : ''}`);
  };
  add('Entry points', index.entries.map((item) => `${item.path} (${item.reason})`), limits.entries, 'index folder <path>');
  add('Hubs', [...files].sort((a, b) => b.importers.length - a.importers.length || a.path.localeCompare(b.path)).map((file) => `${file.path} (${file.importers.length})`), limits.hubs, 'index folder <path>');
  add('Largest files', [...files].sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path)).map((file) => `${file.path} (${file.lines} lines)`), limits.largest, 'index folder <path>');
  if (index.frameworks.nextjs?.detected) add('Next.js routes', [...new Set(index.frameworks.nextjs.routes.map((item) => item.url).filter(Boolean))], limits.routes, 'index route');
  if (index.frameworks.electronIpc?.detected) add('Electron channels', index.frameworks.electronIpc.channels.map((item) => item.channel), limits.channels, 'index channel');
  add('Scripts', index.scripts.map((item) => `${item.path}:${item.name}`), limits.scripts, 'index file <package.json>');
  items.push(`Environment: ${index.frameworks.env?.names?.length ?? 0} variable names.`);
  const models = (index.schemas?.entities ?? []).filter((item) => ['prisma', 'drizzle'].includes(item.kind)).map((item) => item.name);
  add('Database models', models, limits.models, 'index file <schema path>');
  items.push(`Lookups: ${['folder <path>', 'file <path>', 'symbol <name>', 'route <url>', 'channel <name>'].map((args) => `code-map index ${args}`).join('; ')}.\nThe index helps you find code. The code is the source of truth.`);
  return items;
}
