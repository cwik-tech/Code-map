// Snapshot inventory by stack. A parsed file can also be malformed. CSS scanning is not a CSS parser.
import { ignored, isCode } from './project.mjs';
import { shellExtension } from './shell/project.mjs';
// A shell script without an extension counts as shell only when Code-map parsed it, because its first line decides it.
const stackOf = (path, file) => /\.pyi?$/.test(path) ? 'Python' : /\.[jt]sx$/.test(path) ? 'JSX and TSX' : /\.[cm]?ts$/.test(path) ? 'TypeScript'
  : /\.[cm]?js$/.test(path) ? 'JavaScript' : /\.json$/.test(path) ? 'JSON' : /\.css$/.test(path) ? 'CSS' : shellExtension.test(path) || file?.language === 'shell' ? 'Shell' : 'other';

/** Uses discovery paths, actual parser facts and already read JSON texts. Counts expressions, rather than matching edges. */
export function completenessTable({ paths, terraform, files, texts, pythonAvailable = false }) {
  const parsed = new Map(files.map((file) => [file.path, file]));
  const rows = new Map(['TypeScript', 'JavaScript', 'JSX and TSX', 'JSON', 'CSS', 'Python', 'Shell', 'other'].map((stack) => [stack,
    { stack, discovered: 0, supported: 0, parsed: 0, skipped: 0, malformed: 0, dynamicallyUnresolved: 0 }]));
  const configs = new Set([...(terraform?.files ?? []), ...(terraform?.summary.unknown ?? [])].map((file) => file.path));
  if (configs.size) rows.set('Terraform', { stack: 'Terraform', discovered: configs.size, supported: configs.size,
    parsed: terraform.files.length, skipped: terraform.summary.unknown.length, malformed: 0, dynamicallyUnresolved: 0 });
  for (const path of paths.filter((path) => !ignored(path))) {
    if (configs.has(path)) continue;
    const file = parsed.get(path), row = rows.get(stackOf(path, file));
    row.discovered++;
    if (row.stack === 'Python' && pythonAvailable || file?.language === 'python' || isCode(path) || /\.d\.[cm]?ts$/.test(path) || row.stack === 'JSON' || row.stack === 'Shell') row.supported++;
    if (file) {
      row.parsed++; if (file.syntax?.errors) row.malformed++;
      row.dynamicallyUnresolved += (file.edges ?? []).filter((edge) => edge.specifier === null && edge.target === null).length;
    } else if (row.stack === 'JSON' && texts.has(path)) {
      row.parsed++;
      try { JSON.parse(texts.get(path)); } catch { row.malformed++; }
    } else row.skipped++;
  }
  return [...rows.values()];
}
