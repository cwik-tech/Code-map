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

/** Formats a coverage-disclosing "not found" message for lookups that returned no match. */
export function notFoundMessage(index, extra = '') {
  const cov = index.coverage;
  const scope = cov ? ` in indexed languages (${cov.languages.join(', ') || 'none'}; ${cov.sourceFiles} source, ${cov.testFiles} test${cov.rustFiles ? `, ${cov.rustFiles} rust` : ''}${cov.templates ? `, ${cov.templates} template` : ''} files)` : '';
  return `not found${scope}; ${extra ? `${extra} ` : ''}UNKNOWN: search the code.`;
}

/** Lists only direct children. Names, never signatures, appear in a folder detail. */
export function folderItems(index, path) {
  const folder = posix.normalize(path).replace(/\/$/, '') || '.';
  const sourceItems = rankedFiles(index).filter((file) => posix.dirname(file.path) === folder).map((file) => ({ path: file.path,
    purpose: file.purpose, language: file.language, lines: file.lines, estimatedTokens: file.tokens,
    exports: file.exports.map((item) => item.name), importers: file.importers.length, directTests: file.tests.direct.length,
    marks: [...(index.entries.some((item) => item.path === file.path) ? ['entry point'] : []), ...(index.orphans.includes(file.path) ? ['orphan'] : []),
      ...(index.frameworks.nextjs?.detected ? [sideOf(index, file.path)] : [])] }));
  const rustItems = (index.rust?.files ?? []).filter((file) => posix.dirname(file.path) === folder).map((file) => ({ path: file.path,
    purpose: file.purpose, language: 'rust', lines: file.lines, estimatedTokens: file.tokens,
    exports: file.exports.map((item) => item.name), importers: 0, directTests: 0,
    marks: ['rust-nav-only', ...(file.role === 'test' ? ['test'] : [])] }));
  const combined = [...sourceItems, ...rustItems];
  if (combined.length) return combined;
  const testItems = (index.testFiles ?? []).filter((file) => posix.dirname(file.path) === folder).map((file) => ({ path: file.path,
    purpose: `${file.framework} ${file.role} (${file.cases} cases)`, language: file.language, lines: file.lines, estimatedTokens: file.tokens,
    exports: [], importers: 0, directTests: 0, marks: [file.role] }));
  if (testItems.length) return testItems;
  const templates = (index.templates ?? []).filter((item) => posix.dirname(item.path) === folder).map((item) => ({ path: item.path,
    purpose: 'scaffold template fragment', language: 'template', lines: 0, estimatedTokens: 0, exports: [], importers: 0, directTests: 0, marks: ['template'] }));
  return templates;
}

/** Provides file facts with signatures and separately labelled history provenance. */
export function fileItems(index, path) {
  const normalized = posix.normalize(path);
  const file = index.files.find((item) => item.path === normalized);
  if (!file) {
    const rustFile = (index.rust?.files ?? []).find((item) => item.path === normalized);
    if (rustFile) return [{ path: rustFile.path, purpose: rustFile.purpose, language: 'rust', role: rustFile.role, crate: rustFile.crate,
      lines: rustFile.lines, bytes: rustFile.bytes, estimatedTokens: rustFile.tokens, exports: rustFile.exports.map(({ name, category, line, signature, documented }) => ({ name, category, line, consumers: 0, signature, documented })),
      undocumentedExports: rustFile.exports.filter((item) => item.documented === false).map((item) => item.name),
      imports: rustFile.imports, importers: [], directTests: [], transitiveTests: 0, historyCommit: index.historyCommit,
      commits: 0, recentChanges: [], coChanges: [], environmentNames: [], note: 'Navigation-only Rust facts; no lint findings emitted.' }];
    const testFile = (index.testFiles ?? []).find((item) => item.path === normalized);
    if (testFile) return [{ path: testFile.path, language: testFile.language, role: testFile.role, framework: testFile.framework, kind: testFile.kind, cases: testFile.cases, lines: testFile.lines, bytes: testFile.bytes, estimatedTokens: testFile.tokens }];
    const template = (index.templates ?? []).find((item) => item.path === normalized);
    if (template) return [{ path: template.path, role: 'template', note: 'Scaffold template fragment; excluded from live import checks.' }];
    const scripts = index.scripts.filter((item) => item.path === path).map((item) => item.name);
    const models = (index.schemas?.entities ?? []).filter((item) => item.path === path).map(({ name, kind, state }) => ({ name, kind, state }));
    return scripts.length || models.length ? [{ path, scripts, models }] : [notFoundMessage(index)];
  }
  const e2eRouteTests = (index.frameworks.nextjs?.e2eLinks ?? []).filter((link) => link.routePath === file.path).map((link) => `${link.testPath}:${link.line} (${link.method} ${link.url})`);
  const declaredBoundaries = (index.frameworks.boundaries?.entries ?? []).filter((entry) => entry.path === file.path).map((entry) => ({ tests: entry.tests, provenance: entry.provenance }));
  return [{ path: file.path, purpose: file.purpose, language: file.language, lines: file.lines, bytes: file.bytes,
    estimatedTokens: file.tokens, exports: file.exports.map(({ name, category, line, consumers, signature, documented }) => ({ name, category, line, consumers: consumers.length, signature, documented })),
    undocumentedExports: file.exports.filter((item) => item.documented === false).map((item) => item.name),
    imports: [...new Set(file.imports.map((item) => item.target ?? item.specifier ?? 'UNKNOWN'))], importers: file.importers,
    directTests: file.tests.direct, transitiveTests: file.tests.transitive.length,
    ...(e2eRouteTests.length ? { e2eRouteTests } : {}),
    ...(declaredBoundaries.length ? { declaredBoundaries } : {}),
    historyCommit: index.historyCommit, commits: file.commits,
    recentChanges: index.changes?.commits.filter((item) => item.files.includes(file.path)).map(({ sha, date, subject }) => ({ sha, date, subject })) ?? [],
    coChanges: file.coChanges, environmentNames: [...new Set((index.frameworks.env?.reads ?? []).filter((item) => item.path === file.path).map((item) => item.name ?? 'UNKNOWN'))] }];
}

/** Exact, case-sensitive names include aliases, default and qualified local names such as Class.method. */
export function symbolItems(index, name) {
  const tests = new Set(index.files.flatMap((file) => [...file.tests.direct, ...file.tests.transitive]));
  const results = index.names.filter((item) => item.name === name).map((item) => {
    if (!item.exported) return item;
    const { consumers = [], ...definition } = item;
    return { ...definition, sourceUsers: consumers.filter((path) => !tests.has(path)), testUsers: consumers.filter((path) => tests.has(path)) };
  });
  return results.length ? results : [notFoundMessage(index)];
}

/** Keeps brief lists bounded and states both the omitted count and a lookup command. */
export function briefItems(index) {
  const files = index.files, folders = [...new Set(files.map((file) => posix.dirname(file.path)))].sort();
  const exports = files.flatMap((file) => file.exports), frameworks = [];
  if (index.frameworks.nextjs?.detected) frameworks.push('Next.js');
  if (index.frameworks.electron?.detected) frameworks.push('Electron');
  if (index.tauri?.detected) frameworks.push('Tauri');
  const langs = index.coverage?.languages ?? [...new Set(files.map((file) => file.language))];
  const items = [`${index.project}: ${langs.join(', ')}; ${frameworks.join(', ') || 'no detected framework'}; ${files.length} source files, ${index.tests} test files, ${folders.length} folders, ${exports.length} exports${index.rust?.files?.length ? `, ${index.rust.files.length} Rust files (nav-only)` : ''}.`,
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
  if (index.tauri?.detected) add('Tauri commands', index.tauri.channels.map((item) => item.channel), limits.channels, 'index channel');
  if (index.rust?.crates?.length) add('Rust crates', index.rust.crates.map((item) => `${item.name} (${item.path})`), limits.scripts, 'index folder <crate>');
  add('Scripts', index.scripts.map((item) => `${item.path}:${item.name}`), limits.scripts, 'index file <package.json>');
  items.push(`Environment: ${index.frameworks.env?.names?.length ?? 0} variable names.`);
  const models = (index.schemas?.entities ?? []).filter((item) => ['prisma', 'drizzle'].includes(item.kind)).map((item) => item.name);
  add('Database models', models, limits.models, 'index file <schema path>');
  items.push(`Lookups: ${['folder <path>', 'file <path>', 'symbol <name>', 'callers <name>', 'route <url>', 'channel <name>'].map((args) => `code-map index ${args}`).join('; ')}.\nThe index helps you find code. The code is the source of truth.`);
  return items;
}
