// Generic traversal of the shell syntax tree (lib/shell/parse.mjs). Words count as nodes, so that the commands inside
// command substitutions, process substitutions and expansion operands are found too.

/** The child nodes of one node, in source order. */
export function childrenOf(node) {
  if (!node || typeof node !== 'object') return [];
  switch (node.type) {
    case 'list': return node.items;
    case 'andor': return [node.first, ...node.rest.map((item) => item.pipeline)];
    case 'pipeline': return node.commands;
    case 'simple': return [...node.assignments.flatMap((item) => item.value?.array ?? [item.value]), ...node.words.flatMap((word) => [word, ...(word.array ?? [])]), ...redirectTargets(node)].filter(Boolean);
    case 'function': return [node.body, ...(node.args ?? [])];
    case 'group': return [node.body, ...(node.always ? [node.always] : []), ...redirectTargets(node)];
    case 'subshell': return [node.body, ...redirectTargets(node)];
    case 'if': return [...node.clauses.flatMap((clause) => [clause.condition, clause.body]), ...(node.elseBody ? [node.elseBody] : []), ...redirectTargets(node)];
    case 'loop': return [node.condition, node.body, ...redirectTargets(node)];
    case 'for': return [...(node.words ?? []), node.body, ...redirectTargets(node)];
    case 'case': return [...(node.subject ? [node.subject] : []), ...node.arms.flatMap((arm) => [...arm.patterns, arm.body]), ...redirectTargets(node)];
    case 'test': return [...node.words, ...redirectTargets(node)];
    case 'arith': return [...(node.words ?? []), ...redirectTargets(node)];
    default: return node.parts ? partsChildren(node.parts) : [];
  }
}

// The expansions of an unquoted here-document body run like those of a word (lib/shell/redirects.mjs).
const redirectTargets = (node) => (node.redirects ?? []).flatMap((item) => [item.target, ...(item.heredoc?.words ?? [])]).filter(Boolean);

function partsChildren(parts) {
  const result = [];
  for (const part of parts) {
    if (part.type === 'command' || part.type === 'process') result.push(part.body);
    else if (part.type === 'dquoted') result.push(...partsChildren(part.parts));
    else if (part.type === 'param') result.push(...partsChildren(part.nested ?? []));
    else if (part.type === 'arith') result.push(...(part.words ?? []));
  }
  return result;
}

/** True for a word node: it has parts and no type. */
export const isWord = (node) => node && !node.type && Array.isArray(node.parts);

/** The text of a word without quotes when it has no expansion, else null. */
export function staticText(word) {
  if (!word) return null;
  let text = '';
  for (const part of word.parts) {
    if (part.type === 'literal' || part.type === 'quoted') text += part.value;
    else if (part.type === 'dquoted') {
      for (const inner of part.parts) { if (inner.type === 'literal' || inner.type === 'quoted') text += inner.value; else return null; }
    } else return null;
  }
  return text;
}

/** Moves the line numbers of a tree, for the commands of a backquote substitution that a nested parser read. */
export function shiftLines(node, offset) {
  if (!offset || node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) shiftLines(item, offset); return; }
  for (const key of ['line', 'end']) if (typeof node[key] === 'number') node[key] += offset;
  for (const value of Object.values(node)) if (value && typeof value === 'object') shiftLines(value, offset);
}

export const emptyWord = (line) => ({ parts: [], text: '', line });
