// The subcommand dispatch of a launcher: a top-level `case` on "$1" whose arms call functions of the script. A run with a
// literal first argument selects arms the way the shell does: in source order, with fallthrough. Static only.
import { childrenOf, staticText } from './walk.mjs';

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * One case pattern as { literal }, { regex } or { unknown: true }. Quoted text is literal. Unquoted `*`, `?` and closed
 * bracket expressions are globs. A pattern with an expansion, an extended glob or a character class is unknown.
 */
export function patternOf(word) {
  let source = '', literal = '', glob = false;
  const add = (text, quoted) => {
    if (quoted) { source += escape(text); literal += text; return true; }
    for (let index = 0; index < text.length; index++) {
      const c = text[index];
      if (c === '*') { source += '.*'; glob = true; }
      else if (c === '?') { source += '.'; glob = true; }
      else if (c === '(' || (/[@+!]/.test(c) && text[index + 1] === '(')) return false;
      else if (c === '[') {
        const close = text.indexOf(']', index + (/[!^]/.test(text[index + 1] ?? '') ? 3 : 2));
        if (close < 0) { source += '\\['; literal += c; continue; }
        let body = text.slice(index + 1, close);
        if (body.includes('[:')) return false;
        const negate = /^[!^]/.test(body);
        if (negate) body = body.slice(1);
        source += `[${negate ? '^' : ''}${body.replace(/[\\\]^[]/g, '\\$&')}]`;
        glob = true;
        index = close;
      } else { source += escape(c); literal += c; }
    }
    return true;
  };
  for (const part of word.parts) {
    const ok = part.type === 'literal' ? add(part.value, false) : part.type === 'quoted' ? add(part.value, true)
      : part.type === 'dquoted' && part.parts.every((inner) => inner.type === 'literal' || inner.type === 'quoted') ? add(part.parts.map((inner) => inner.value).join(''), true) : false;
    if (!ok) return { unknown: true };
  }
  return glob ? { regex: `^${source}$` } : { literal };
}

const matches = (pattern, value) => pattern.literal !== undefined ? pattern.literal === value : new RegExp(pattern.regex, 's').test(value);

/**
 * The dispatch of a script: a top-level `case` on "$1", or on a variable that the top level sets only from "$1", whose arms
 * call functions of the script. Returns { arms: [{ patterns, words, functions, terminator, line }] } in source order, or null.
 */
export function dispatchOf(cases, functions, assignments) {
  const known = new Set(functions.flatMap((unit) => [unit.name, ...unit.aliases]));
  const fromFirst = (word) => {
    const part = singleParam(word);
    if (!part) return false;
    if (part.name === '1' && (!part.op || part.op === ':-' || part.op === '-')) return true;
    const sets = assignments.filter((item) => item.name === part.name && item.unit === null);
    return sets.length > 0 && sets.every((item) => item.value && singleParam(item.value)?.name === '1');
  };
  for (const { node, unit } of cases) {
    if (unit !== null || !node.subject || !fromFirst(node.subject)) continue;
    const arms = node.arms.map((arm) => {
      const patterns = arm.patterns.map(patternOf);
      return { patterns, words: patterns.filter((item) => item.literal !== undefined).map((item) => item.literal),
        functions: [...new Set(commandNames(arm.body).filter((name) => known.has(name)))], terminator: arm.terminator, line: arm.line };
    });
    if (arms.some((arm) => arm.functions.length)) return { arms };
  }
  return null;
}

/**
 * The functions that a run with this first argument reaches. `;&` falls through to the next arm, and `;;&` and `;|` go on
 * testing. An unknown first argument, or an unknown pattern before the match, names no function.
 */
export function dispatched(dispatch, first) {
  if (!dispatch || first === null) return [];
  const found = [];
  let falling = false;
  for (const arm of dispatch.arms) {
    if (!falling) {
      if (arm.patterns.some((pattern) => pattern.unknown)) return found;
      if (!arm.patterns.some((pattern) => matches(pattern, first))) continue;
    }
    found.push(...arm.functions);
    falling = arm.terminator === ';&';
    if (falling || arm.terminator === ';;&' || arm.terminator === ';|') continue;
    break;
  }
  return [...new Set(found)];
}

/** A word that is one parameter expansion, quoted or not: `$1`, "${cmd}", ${1:-}. */
function singleParam(word) {
  if (!word || word.parts.length !== 1) return null;
  const part = word.parts[0].type === 'dquoted' && word.parts[0].parts.length === 1 ? word.parts[0].parts[0] : word.parts[0];
  return part.type === 'param' && part.name ? part : null;
}

/** The static names of the commands in a node, in source order, outside nested functions. */
function commandNames(node) {
  const names = [];
  const visit = (current) => {
    if (!current || typeof current !== 'object' || current.type === 'function') return;
    if (current.type === 'simple') { const name = staticText(current.words[0]); if (name !== null) names.push(name); }
    for (const child of childrenOf(current)) visit(child);
  };
  visit(node);
  return names;
}
