// Bounded 1-to-1 semantic matching for renamed or moved test cases before reporting them as removed.
const activeStatuses = new Set(['active', 'focused', 'expected-failure']);

/** Maps each case ID to the source unit keys that it directly references. */
function directUnitsByCase(tests) {
  const map = new Map();
  for (const unit of tests?.units ?? []) {
    for (const caseId of unit.direct ?? []) {
      const list = map.get(caseId);
      if (list) list.push(unit.key);
      else map.set(caseId, [unit.key]);
    }
  }
  return map;
}

/** Maps a "path#name" unit key through file renames. */
function mapUnitKey(key, rename) {
  const cut = key.lastIndexOf('#');
  return cut < 0 ? key : `${rename(key.slice(0, cut))}${key.slice(cut)}`;
}

/** Builds a strict semantic signature for a runnable case. Weak/assertion-less cases return null. */
function signatureOf(item, directUnits, rename, requireUnits = false) {
  if (!activeStatuses.has(item.status) || !(item.assertions > 0)) return null;
  const units = [...new Set((directUnits.get(item.id) ?? []).map((k) => mapUnitKey(k, rename)))].sort();
  if (requireUnits && !units.length) return null;
  const targets = [...new Set((item.failureTargets ?? []).map((k) => mapUnitKey(k, rename)))].sort();
  const kinds = [...new Set(item.kinds ?? [])].sort();
  return JSON.stringify({
    expectedFailure: !!item.expectedFailure,
    assertions: item.assertions,
    failures: item.failures ?? 0,
    kinds,
    targets,
    units,
  });
}

/** Collects unique 1-to-1 signature matches between unmatched base and head entries. */
function matchUnique(baseList, headList, sigBase, sigHead, matched) {
  const baseGroups = new Map(), headGroups = new Map();
  for (const entry of baseList) {
    if (matched.has(entry.id)) continue;
    const sig = sigBase(entry);
    if (!sig) continue;
    const bucket = baseGroups.get(sig);
    if (bucket) bucket.push(entry); else baseGroups.set(sig, [entry]);
  }
  for (const entry of headList) {
    const sig = sigHead(entry);
    if (!sig) continue;
    const bucket = headGroups.get(sig);
    if (bucket) bucket.push(entry); else headGroups.set(sig, [entry]);
  }
  const usedHead = new Set();
  for (const [sig, bItems] of baseGroups) {
    const hItems = headGroups.get(sig);
    if (bItems.length === 1 && hItems?.length === 1) {
      matched.add(bItems[0].id);
      usedHead.add(hItems[0].id);
    }
  }
  return usedHead;
}

/**
 * Returns Set of unmatched base case IDs that correspond 1-to-1 to unmatched head cases
 * (either title rename within the same file, or move across test files with identical source targets).
 * Ambiguous matches (2+ candidates) and reduced assertions are never matched.
 */
export function matchedRenamedCaseIds(baseAnalysis, headAnalysis, rename, baseEntries, headEntries) {
  const baseIds = new Set(baseEntries.map((e) => e.id));
  const headIds = new Set(headEntries.map((e) => e.id));
  const unmatchedBase = baseEntries.filter((e) => activeStatuses.has(e.item.status) && !headIds.has(e.id));
  let unmatchedHead = headEntries.filter((e) => activeStatuses.has(e.item.status) && !baseIds.has(e.id));
  if (!unmatchedBase.length || !unmatchedHead.length) return new Set();

  const baseUnits = directUnitsByCase(baseAnalysis?.tests);
  const headUnits = directUnitsByCase(headAnalysis?.tests);
  const identity = (p) => p;
  const matched = new Set();

  // Pass 1: title rename inside the same test file (after git rename mapping).
  const byFile = new Map();
  for (const entry of unmatchedBase) {
    const path = rename(entry.item.path);
    const list = byFile.get(path);
    if (list) list.push(entry); else byFile.set(path, [entry]);
  }
  const usedHead = new Set();
  for (const [path, bList] of byFile) {
    const hList = unmatchedHead.filter((e) => e.item.path === path);
    if (!hList.length) continue;
    const hit = matchUnique(bList, hList, (e) => signatureOf(e.item, baseUnits, rename, false), (e) => signatureOf(e.item, headUnits, identity, false), matched);
    for (const id of hit) usedHead.add(id);
  }
  unmatchedHead = unmatchedHead.filter((e) => !usedHead.has(e.id));

  // Pass 2: case move across test files (must link to at least one source unit).
  matchUnique(unmatchedBase, unmatchedHead, (e) => signatureOf(e.item, baseUnits, rename, true), (e) => signatureOf(e.item, headUnits, identity, true), matched);
  return matched;
}
