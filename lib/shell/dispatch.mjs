// The subcommand dispatch of a launcher: a top-level `case` on "$1" whose arms call functions of the script. A run with a
// literal first argument selects arms the way the shell does: in source order, with fallthrough. Static only.
import { childrenOf, staticText } from './walk.mjs';

// A pattern or a first argument above these sizes is unknown, so each match stays small. The size of a pattern counts each
// token and each range of a bracket expression.
const maxSize = 256, maxValue = 4096;

/**
 * One case pattern as { literal }, { tokens } or { unknown: true }. Quoted text is literal. Unquoted `*`, `?` and closed
 * bracket expressions are glob tokens. A pattern with an expansion, an extended glob or a character class is unknown.
 * The matcher below reads the tokens directly, so a pattern from a scanned script never becomes a regular expression.
 */
export function patternOf(word) {
  const tokens = [];
  let literal = '', glob = false, size = 0;
  const add = (text, quoted) => {
    for (let index = 0; index < text.length; index++) {
      const c = text[index];
      if (quoted) { tokens.push({ char: c }); literal += c; continue; }
      if (c === '*') { if (tokens.at(-1)?.star !== true) tokens.push({ star: true }); glob = true; }
      else if (c === '?') { tokens.push({ any: true }); glob = true; }
      else if (c === '(' || (/[@+!]/.test(c) && text[index + 1] === '(')) return false;
      else if (c === '[') {
        const negate = /[!^]/.test(text[index + 1] ?? ''), first = index + (negate ? 2 : 1);
        const close = text.indexOf(']', first + 1);
        if (close < 0) { tokens.push({ char: c }); literal += c; continue; }
        const body = text.slice(first, close);
        if (body.includes('[:')) return false;
        const ranges = [];
        for (let at = 0; at < body.length; at++) {
          if (body[at + 1] === '-' && at + 2 < body.length && body[at] <= body[at + 2]) { ranges.push([body[at], body[at + 2]]); at += 2; }
          else ranges.push([body[at], body[at]]);
        }
        tokens.push({ ranges, negate });
        size += ranges.length;
        if (size > maxSize) return false;
        glob = true;
        index = close;
      } else { tokens.push({ char: c }); literal += c; }
    }
    return true;
  };
  for (const part of word.parts) {
    const ok = part.type === 'literal' ? add(part.value, false) : part.type === 'quoted' ? add(part.value, true)
      : part.type === 'dquoted' && part.parts.every((inner) => inner.type === 'literal' || inner.type === 'quoted') ? add(part.parts.map((inner) => inner.value).join(''), true) : false;
    if (!ok || tokens.length + size > maxSize) return { unknown: true };
  }
  return glob ? { tokens } : { literal };
}

const single = (token, c) => token.any || (token.char !== undefined ? token.char === c : token.ranges.some(([from, to]) => from <= c && c <= to) !== token.negate);

/** Glob matching with one remembered star, as in fnmatch: at most tokens times characters steps, without backtracking explosion. */
function globMatches(tokens, value) {
  let token = 0, at = 0, star = -1, resume = 0;
  while (at < value.length) {
    if (token < tokens.length && tokens[token].star) { star = token++; resume = at; continue; }
    if (token < tokens.length && single(tokens[token], value[at])) { token++; at++; continue; }
    if (star < 0) return false;
    token = star + 1; at = ++resume;
  }
  while (token < tokens.length && tokens[token].star) token++;
  return token === tokens.length;
}

const matches = (pattern, value) => pattern.literal !== undefined ? pattern.literal === value : value.length <= maxValue && globMatches(pattern.tokens, value);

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
