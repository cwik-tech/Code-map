// Builds reverse caller/reference indexes across TS/JS, Python, Shell and Rust declarations for `code-map index callers`.

/** Collects reverse source callers and test callers keyed by target `"path#symbol"`. */
export function buildCallersIndex(analysis, rust = null) {
  const callers = {}, add = (key, bucket, entry) => {
    if (!callers[key]) callers[key] = { source: [], tests: [] };
    const list = callers[key][bucket];
    if (!list.some((item) => item.path === entry.path && item.name === entry.name && item.line === entry.line)) list.push(entry);
  };
  const files = new Map(analysis.files.map((file) => [file.path, file]));
  // 1. Declaration-level references saved before stripping `metrics.references`.
  for (const [callerPath, symbols] of Object.entries(analysis.api?.symbols ?? {})) {
    for (const sym of symbols) {
      for (const ref of sym.references ?? []) {
        const cut = ref.lastIndexOf('#');
        if (cut < 0) continue;
        const targetPath = ref.slice(0, cut), targetName = ref.slice(cut + 1);
        if (targetName === '*') continue;
        add(`${targetPath}#${targetName}`, 'source', { path: callerPath, name: sym.name, line: null, kind: 'reference' });
      }
    }
  }
  // 2. Import edges give exact line numbers for source and test imports.
  for (const file of analysis.files) {
    for (const edge of file.imports ?? []) {
      if (!edge.target) continue;
      for (const name of [...new Set([...(edge.valueNames ?? []), ...(edge.typeNames ?? [])])]) {
        if (name === '*') continue;
        add(`${edge.target}#${name}`, 'source', { path: file.path, name: '(import)', line: edge.line ?? null, kind: edge.kind ?? 'import' });
      }
    }
  }
  for (const edge of analysis.api?.testImports ?? []) {
    if (!edge.target) continue;
    for (const name of [...new Set(edge.names ?? [])]) {
      if (name === '*') continue;
      add(`${edge.target}#${name}`, 'tests', { path: edge.source, name: '(import)', line: edge.line ?? null, kind: 'import' });
    }
  }
  // 3. Test-unit direct cases give test case names and lines.
  const cases = analysis.tests?.cases ?? [];
  for (const unit of analysis.tests?.units ?? []) {
    const key = unit.key;
    for (const caseId of unit.direct ?? []) {
      const c = cases[caseId];
      if (c) add(key, 'tests', { path: c.path, name: c.suite ? `${c.suite} > ${c.name}` : c.name, line: c.line ?? null, kind: 'test-case' });
    }
  }
  // 4. Shell source-function importers (file-level fallback when exact name is present in valueUses).
  for (const file of files.values()) {
    if (file.language !== 'shell') continue;
    for (const decl of file.declarations ?? []) {
      for (const imp of file.importers ?? []) {
        const importer = files.get(imp);
        const edge = importer?.imports?.find((e) => e.target === file.path && (e.valueNames?.includes(decl.name) || e.valueNames?.includes('*')));
        if (edge) add(`${file.path}#${decl.name}`, 'source', { path: imp, name: '(shell)', line: edge.line ?? null, kind: edge.mode ?? 'shell' });
      }
    }
  }
  // 5. Rust entries remain empty arrays unless future cross-file links are present.
  for (const item of rust?.names ?? []) {
    const key = `${item.path}#${item.name}`;
    if (!callers[key]) callers[key] = { source: [], tests: [] };
  }
  return callers;
}

/** Formats lookup items for `code-map index callers <symbol>`. */
export function callerItems(index, symbol, notFoundText) {
  const matches = index.names.filter((item) => item.name === symbol);
  if (!matches.length) return [notFoundText];
  const table = index.callers ?? {};
  return matches.map((item) => {
    const origin = item.declaredIn && item.declaredIn !== item.path ? `${item.declaredIn}#${item.declaredName ?? item.name}` : `${item.path}#${item.name}`;
    const entry = table[origin] ?? table[`${item.path}#${item.name}`] ?? { source: [], tests: [] };
    return {
      name: item.name,
      path: item.path,
      line: item.line ?? null,
      kind: item.kind,
      language: item.language,
      exported: !!item.exported,
      sourceCallers: entry.source,
      testCallers: entry.tests,
      note: 'Static call/reference edges; dynamic dispatch remains UNKNOWN.',
    };
  });
}
