// Reads purpose comments before the first statement with the installed TypeScript parser's comment ranges.
import ts from 'typescript';

/**
 * Keeps leading comments except copyright and license notices. It also handles a Unix shebang. When the first statement
 * is a declaration, the last `/**` comment documents that declaration, not the file, so it is not part of the header.
 */
export function sourceHeader(source) {
  const first = source.statements[0];
  if (first === undefined) return '';
  const start = source.text.startsWith('#!') ? source.text.indexOf('\n') + 1 : 0;
  const ranges = (ts.getLeadingCommentRanges(source.text, start) ?? []).filter((range) => range.end <= first.getStart(source));
  const declaration = !ts.isImportDeclaration(first) && !ts.isImportEqualsDeclaration(first) && !ts.isExpressionStatement(first)
    && !(ts.isExportDeclaration(first) && first.moduleSpecifier !== undefined);
  if (declaration && ranges.length && source.text.startsWith('/**', ranges.at(-1).pos)) ranges.pop();
  return ranges
    .map((range) => source.text.slice(range.pos, range.end).replace(/^\/\*\*?/, '').replace(/\*\/$/, '').split('\n')
      .map((line) => line.replace(/^\s*(\/\/+|\*)\s?/, '').trimEnd()).join('\n').trim())
    .filter((text) => !/\b(?:copyright|licen[cs]e[ds]?|SPDX)\b/i.test(text)).join('\n').trim();
}
