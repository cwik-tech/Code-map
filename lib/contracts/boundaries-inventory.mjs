// Optional read-only adapter for scripts/ci/boundaries.json (and boundary-exclusions.tsv) declared boundary inventories.
// Maps declared handler -> boundary tests with explicit provenance. Never acts as an ARCH-RULE import allowlist.
const candidatePaths = ['scripts/ci/boundaries.json', '.cwik/boundaries.json'];
const exclusionPath = 'scripts/ci/boundary-exclusions.tsv';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const asStrings = (value) => Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim()) : typeof value === 'string' && value.trim() ? [value] : [];

function normalizeEntry(raw) {
  if (!isRecord(raw)) return null;
  const path = typeof raw.handler === 'string' ? raw.handler : typeof raw.path === 'string' ? raw.path : typeof raw.file === 'string' ? raw.file : null;
  if (!path) return null;
  const tests = [...new Set([
    ...asStrings(raw.tests),
    ...asStrings(raw.boundaryTests),
    ...asStrings(raw.test),
  ])].sort();
  return {
    path,
    input: raw.input ?? null,
    identity: raw.identity ?? null,
    policy: raw.policy ?? null,
    operation: raw.operation ?? null,
    tests,
    provenance: 'declared-inventory',
  };
}

function parseExclusions(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const rows = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cols = rawLine.split('\t').map((c) => c.trim());
    if (cols[0] && cols[0] !== 'path' && cols[0] !== 'file') rows.push({ path: cols[0], reason: cols.slice(1).filter(Boolean).join(' ') || null });
  }
  return rows;
}

/** Parses optional declared boundary inventories from snapshot texts without touching the live filesystem. */
export function readBoundariesInventory(allPaths, texts) {
  const source = candidatePaths.find((path) => allPaths.includes(path));
  if (!source) return null;
  const rawText = texts.get(source);
  if (rawText === undefined) return { detected: true, state: 'UNKNOWN', source, reason: 'unreadable', entries: [], exclusions: [], exclusionsSource: null };
  let parsed;
  try { parsed = JSON.parse(rawText); } catch {
    return { detected: true, state: 'UNKNOWN', source, reason: 'invalid-json', entries: [], exclusions: [], exclusionsSource: null };
  }
  const list = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.boundaries) ? parsed.boundaries
    : isRecord(parsed) && Array.isArray(parsed.entries) ? parsed.entries : isRecord(parsed) && Array.isArray(parsed.handlers) ? parsed.handlers : null;
  if (!list) return { detected: true, state: 'UNKNOWN', source, reason: 'unrecognized-schema', entries: [], exclusions: [], exclusionsSource: null };
  const entries = list.map(normalizeEntry).filter(Boolean).sort((a, b) => a.path.localeCompare(b.path));
  const hasExclusions = allPaths.includes(exclusionPath);
  const exclusions = hasExclusions ? parseExclusions(texts.get(exclusionPath)) : [];
  return {
    detected: true,
    state: 'KNOWN',
    source,
    exclusionsSource: hasExclusions ? exclusionPath : null,
    entries,
    exclusions,
    provenance: 'declared-inventory',
  };
}
