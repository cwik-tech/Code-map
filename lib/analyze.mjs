// Static facts about one TypeScript or JavaScript file: declarations, imports and exports.
// TypeScript parses the file and binds its names for static metrics. Code-map keeps only the syntax errors of the parser, and it executes no source.
import { createHash } from 'node:crypto';
import { dirname, posix } from 'node:path';
import ts from 'typescript';
import { exportSignatures } from './api-signatures.mjs';
import { codeExtensions } from './project.mjs';
import { lineCount } from './git.mjs';
import { scanPatterns, syntaxErrors } from './patterns.mjs';
import { isOptionalDynamicLoad, localChecker, sourceMetrics } from './source-metrics.mjs';
import { pathCandidates } from './path-candidates.mjs';
import { exportedRegistrars } from './test-bindings.mjs';
import { scanTests, helperAssertions } from './test-scan.mjs';
import { envReads } from './frameworks/env.mjs';
import { reactFacts } from './frameworks/react-facts.mjs';
import { templatePattern } from './dynamic-patterns.mjs';
import { sourceModels } from './models/models.mjs';
import { sourceHeader } from './codebase-index/header.mjs';

/** The TypeScript script kind of a file name: TSX, JSX, JS or TS. */
export function scriptKind(path) {
  if (path.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (path.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(path)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** Turns an import specifier into a repository path, or null when it names a package. */
export function createResolver(files, aliasInfo) {
  const exists = (path) => files.has(path);
  const candidates = (base) => {
    const list = [base, ...codeExtensions.map((extension) => base + extension),
      ...codeExtensions.map((extension) => `${base}/index${extension}`)];
    const swapped = /\.([cm]?)jsx?$/.exec(base);
    if (swapped) {
      const stem = base.slice(0, -swapped[0].length);
      list.push(`${stem}.${swapped[1]}ts`, `${stem}.tsx`, `${stem}.ts`);
    }
    return list;
  };
  const first = (base) => candidates(posix.normalize(base)).find(exists) ?? null;
  return (from, specifier, mode = 'static') => {
    if (aliasInfo.projects) {
      const source = posix.resolve('/', from);
      const project = aliasInfo.projects.find((project) => project.files.has(source))
        ?? aliasInfo.projects.find((project) => /\/(?:tsconfig|jsconfig)\.json$/.test(project.path)
          && (project.directory === '/' || source.startsWith(project.directory + '/')));
      if (!project) return specifier.startsWith('.') ? first(posix.join(dirname(from), specifier)) : null;
      const host = aliasInfo.host ?? { fileExists: (path) => files.has(posix.relative('/', path)), readFile: () => undefined };
      const sourceFile = ts.createSourceFile(source, mode === 'require' ? `import x = require('target');`
        : mode === 'dynamic' ? `import('target');` : `import 'target';`, ts.ScriptTarget.Latest, true);
      sourceFile.impliedNodeFormat = ts.getImpliedNodeFormatForFile(source, undefined, host, project.options);
      let usage;
      const visit = (node) => { if (ts.isStringLiteral(node)) usage = node; ts.forEachChild(node, visit); };
      visit(sourceFile);
      const resolutionMode = ts.getModeForUsageLocation(sourceFile, usage, project.options);
      const resolved = ts.resolveModuleName(specifier, source, project.options, host, undefined, undefined, resolutionMode).resolvedModule;
      const target = resolved ? posix.relative('/', resolved.resolvedFileName) : null;
      if (target && exists(target)) return target;
      // The compiler resolves only code modules. A relative path with an explicit asset extension, such as './globals.css', names its file.
      const asset = specifier.startsWith('.') && /\.[A-Za-z0-9]+$/.test(specifier) && !/\.json$/.test(specifier)
        && !codeExtensions.some((extension) => specifier.endsWith(extension)) ? posix.normalize(posix.join(dirname(from), specifier)) : null;
      return asset && exists(asset) ? asset : null;
    }
    if (specifier.startsWith('.')) return first(posix.join(dirname(from), specifier));
    for (const { pattern, target } of aliasInfo.aliases) {
      const star = pattern.indexOf('*');
      if (star < 0 ? specifier !== pattern : !(specifier.startsWith(pattern.slice(0, star)) && specifier.endsWith(pattern.slice(star + 1)))) continue;
      const middle = star < 0 ? '' : specifier.slice(star, specifier.length - (pattern.length - star - 1));
      const found = first(target.replace('*', middle));
      if (found) return found;
    }
    if (aliasInfo.baseUrl !== null) return first(posix.join(aliasInfo.baseUrl || '.', specifier));
    return null;
  };
}

/** The package of a bare specifier: `@scope/name` or the first path segment. */
export function packageName(specifier) {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** `options.tests` also scans test cases; test files only. */
export function analyzeFile(path, text, resolve, options = {}) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind(path));
  const implementations = new Set(source.statements.filter(ts.isFunctionDeclaration)
    .filter((statement) => statement.body !== undefined).map((statement) => statement.name?.text ?? 'default'));
  const facts = { path, contentDigest: createHash('sha256').update(text).digest('hex'), lines: lineCount(text), header: fileHeader(source), imports: [], externals: [], exports: [], declarations: [], uses: {}, valueUses: {}, edges: [], reexports: [] };
  // `uses` includes types for navigation; `valueUses` excludes explicit type-only names.
  // "*" is a possible namespace/re-export reference, never proof of calls.
  const reference = (specifier, names = ['*'], valueNames = names, node = source, mode = 'static', kind = valueNames.length ? 'value' : names.length ? 'type' : 'side-effect') => {
    const target = typeof specifier === 'string' ? resolve(path, specifier, mode) : null;
    const literal = node.moduleSpecifier ?? node.moduleReference?.expression ?? node.arguments?.[0] ?? node.argument?.literal;
    const start = literal ? source.getLineAndCharacterOfPosition(literal.getStart(source)) : null;
    const end = literal ? source.getLineAndCharacterOfPosition(literal.getEnd()) : null;
    facts.edges.push({ target, specifier, kind, mode, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      ...(start && end ? { specifierSpan: { line: start.line + 1, column: start.character + 1, endLine: end.line + 1, endColumn: end.character + 1 } } : {}),
      typeNames: names.filter(name => !valueNames.includes(name)), valueNames });
    if (target) {
      facts.imports.push(target);
      if (target !== path) facts.uses[target] = [...new Set([...(facts.uses[target] ?? []), ...names])];
      if (target !== path) facts.valueUses[target] = [...new Set([...(facts.valueUses[target] ?? []), ...valueNames])];
    } else if (typeof specifier === 'string' && !specifier.startsWith('.')) facts.externals.push(packageName(specifier));
  };
  for (const statement of source.statements) {
    if ((ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement))
      && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
      const names = importedNames(statement), values = importedNames(statement, true);
      const typeOnly = ts.isExportDeclaration(statement) ? statement.isTypeOnly : statement.importClause?.isTypeOnly;
      reference(statement.moduleSpecifier.text, names, values, statement, 'static', typeOnly ? 'type' : values.length ? 'value' : 'side-effect');
    }
    if (ts.isImportEqualsDeclaration(statement) && ts.isExternalModuleReference(statement.moduleReference)) {
      const expression = statement.moduleReference.expression;
      reference(expression && ts.isStringLiteralLike(expression) ? expression.text : null,
        ['*'], statement.isTypeOnly ? [] : ['*'], statement, 'require', statement.isTypeOnly ? 'type' : 'value');
    }
    if (ts.isExportDeclaration(statement)) facts.exports.push(...reexportedNames(statement));
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) && !statement.isTypeOnly) {
      facts.reexports.push(...reexportLinks(statement, resolve(path, statement.moduleSpecifier.text)));
    }
    facts.declarations.push(...declarationsOf(source, statement, implementations));
  }
  const checker = localChecker(source);
  dynamicReferences(source, checker, reference, (extra) => { Object.assign(facts.edges[facts.edges.length - 1], extra); });
  for (const declaration of facts.declarations) if (declaration.exported) facts.exports.push(declaration.name);
  facts.imports = [...new Set(facts.imports)].filter((target) => target !== path).sort();
  facts.externals = [...new Set(facts.externals)].sort();
  facts.exports = [...new Set(facts.exports)].sort();
  facts.pathCandidates = pathCandidates(source, () => checker);
  facts.helperAssertions = helperAssertions(source, checker, resolve);
  facts.helperRegistrars = exportedRegistrars(source, checker, resolve);
  facts.syntax = syntaxErrors(source);
  if (!options.tests) facts.patterns = scanPatterns(source, checker);
  facts.exportDetails = sourceMetrics(source, facts, resolve, checker);
  if (options.tests) facts.testScan = scanTests(source, checker, resolve, options);
  else {
    facts.react = reactFacts(source); // directives, process.env reads and handlers, for lib/frameworks/nextjs.mjs
    facts.models = sourceModels(source); // Zod schemas and XState machines, for lib/models/models.mjs
  }
  facts.env = envReads(source); // environment reads of source and test files, for lib/frameworks/env.mjs
  for (const name of facts.exports) if (!facts.exportDetails.some(item => item.name === name) && !source.statements.some(node => hasModifier(node, ts.SyntaxKind.DefaultKeyword) && node.name?.text === name)) {
    const declaration = facts.declarations.find(item => item.name === name);
    facts.exportDetails.push({ name, category: 'value', typeOnly: false, localName: name, line: declaration?.start ?? 1, localReferences: 0 });
  }
  facts.exports = [...new Set(facts.exportDetails.map(item => item.name))].sort();
  // Source files only: the API comparison reads the declared signature of each export (lib/api-signatures.mjs).
  if (!options.tests) facts.signatures = exportSignatures(source, facts.exports, resolve);
  return facts;
}

/** `require('x')` and `import('x')` anywhere in the file. */
function dynamicReferences(source, checker, reference, patternReference) {
  const visit = (node) => {
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
      const name = node.qualifier ? node.qualifier.getText(source).split('.')[0] : '*';
      reference(node.argument.literal.text, [name], [], node, 'type-query', 'type');
    }
    if (ts.isCallExpression(node) && node.arguments.length >= 1
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      const argument = node.arguments[0];
      reference(ts.isStringLiteralLike(argument) ? argument.text : null, ['*'], ['*'], node,
        node.expression.kind === ts.SyntaxKind.ImportKeyword ? 'dynamic' : 'require');
      if (ts.isTemplateExpression(argument)) {
        const pattern = templatePattern(argument);
        if (pattern) patternReference(node.expression.kind === ts.SyntaxKind.ImportKeyword ? { pattern } : { candidatePattern: pattern });
      }
      if (isOptionalDynamicLoad(node, checker)) patternReference({ optional: true });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

/** The names an import or re-export takes from its module. A bare `import 'x'` takes none. */
function importedNames(statement, valuesOnly = false) {
  if (ts.isExportDeclaration(statement)) {
    if (valuesOnly && statement.isTypeOnly) return [];
    const clause = statement.exportClause;
    if (clause === undefined || ts.isNamespaceExport(clause)) return ['*'];
    return clause.elements.filter((element) => !valuesOnly || !element.isTypeOnly).map((element) => (element.propertyName ?? element.name).text);
  }
  const clause = statement.importClause;
  if (clause === undefined) return [];
  if (valuesOnly && clause.isTypeOnly) return [];
  const names = clause.name ? ['default'] : [];
  const bindings = clause.namedBindings;
  if (bindings && ts.isNamespaceImport(bindings)) names.push('*');
  else if (bindings) names.push(...bindings.elements.filter((element) => !valuesOnly || !element.isTypeOnly).map((element) => (element.propertyName ?? element.name).text));
  return names;
}

/** Which exported name comes from which module and name, so a test that imports a barrel reaches the declaring file. */
function reexportLinks(statement, target) {
  const clause = statement.exportClause;
  if (clause === undefined) return [{ name: '*', imported: '*', target }];
  if (ts.isNamespaceExport(clause)) return [{ name: clause.name.text, imported: '*', target }];
  return clause.elements.filter((element) => !element.isTypeOnly).map((element) => ({ name: element.name.text, imported: (element.propertyName ?? element.name).text, target }));
}

function reexportedNames(statement) {
  const clause = statement.exportClause;
  if (clause === undefined) return ['*'];
  if (ts.isNamespaceExport(clause)) return [clause.name.text];
  return clause.elements.map((element) => element.name.text);
}

function hasModifier(node, kind) {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false);
}

function declarationsOf(source, statement, implementations) {
  const exported = hasModifier(statement, ts.SyntaxKind.ExportKeyword);
  const planned = hasModifier(statement, ts.SyntaxKind.DeclareKeyword);
  const base = (name, kind, node, children = []) =>
    ({ name, kind, exported, planned, children, note: commentBefore(source, node), ...lineRange(source, node) });
  if (ts.isFunctionDeclaration(statement)) {
    const declaration = base(statement.name?.text ?? 'default', 'function', statement);
    // Overload signatures share the implementation in this same top-level scope.
    declaration.planned = !implementations.has(declaration.name);
    return [declaration];
  }
  if (ts.isClassDeclaration(statement)) return [base(statement.name?.text ?? 'default', 'class', statement, membersOf(source, statement))];
  if (ts.isInterfaceDeclaration(statement)) return [base(statement.name.text, 'interface', statement)];
  if (ts.isTypeAliasDeclaration(statement)) return [base(statement.name.text, 'type', statement)];
  if (ts.isEnumDeclaration(statement)) return [base(statement.name.text, 'enum', statement)];
  if (ts.isExportAssignment(statement)) return [{ ...base('default', valueKind(statement.expression), statement), exported: true }];
  if (ts.isExpressionStatement(statement)) return commonJsExport(source, statement, base);
  if (!ts.isVariableStatement(statement)) return [];
  const list = statement.declarationList.declarations;
  return list.map((item) => base(item.name.getText(source), variableKind(item), list.length === 1 ? statement : item));
}

/** `module.exports = …` and `exports.name = …` in CommonJS files. */
function commonJsExport(source, statement, base) {
  const expression = statement.expression;
  if (!ts.isBinaryExpression(expression) || expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return [];
  const target = expression.left.getText(source);
  const match = /^(?:module\.)?exports(?:\.(\w+))?$/.exec(target);
  if (!match || (!match[1] && !target.startsWith('module.'))) return [];
  return [{ ...base(match[1] ?? 'module.exports', valueKind(expression.right), statement), exported: true }];
}

function valueKind(node) {
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return 'function';
  if (ts.isClassExpression(node)) return 'class';
  return 'value';
}

function membersOf(source, node) {
  const result = [];
  const members = node.members.filter((member) => ts.isMethodDeclaration(member) || ts.isConstructorDeclaration(member)
    || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member));
  const nameOf = (member) => ts.isConstructorDeclaration(member) ? 'constructor' : member.name.getText(source);
  // A static body cannot implement an instance signature; accessors also stay separate.
  const key = (member) => `${member.kind}:${hasModifier(member, ts.SyntaxKind.StaticKeyword)}:${nameOf(member)}`;
  const implementations = new Set(members.filter((member) => member.body !== undefined).map(key));
  for (const member of members) {
    const name = nameOf(member);
    const isPrivate = hasModifier(member, ts.SyntaxKind.PrivateKeyword) || name.startsWith('#');
    result.push({ name, kind: 'method', exported: !isPrivate,
      planned: hasModifier(member, ts.SyntaxKind.AbstractKeyword) || !implementations.has(key(member)),
      note: commentBefore(source, member), children: [], ...lineRange(source, member) });
  }
  return result;
}

function variableKind(item) {
  const value = item.initializer;
  if (value !== undefined && (ts.isArrowFunction(value) || ts.isFunctionExpression(value))) return 'function';
  if (item.name.getText().endsWith('Schema')) return 'schema';
  return 'value';
}

function lineRange(source, node) {
  return { start: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
    end: source.getLineAndCharacterOfPosition(node.getEnd()).line + 1, startOffset: node.getStart(source), endOffset: node.getEnd() };
}

/** Comments written directly above a declaration, without comment markers. */
function commentBefore(source, node) {
  const ranges = ts.getLeadingCommentRanges(source.text, node.getFullStart()) ?? [];
  return ranges.map((range) => cleanComment(source.text.slice(range.pos, range.end))).join('\n').trim();
}

function cleanComment(raw) {
  return raw.replace(/^\/\*\*?/, '').replace(/\*\/$/, '').split('\n')
    .map((line) => line.replace(/^\s*(\/\/+|\*)\s?/, '').trimEnd()).join('\n').trim();
}

/** Purpose comments before the first statement, without copyright or license notices. */
function fileHeader(source) {
  return sourceHeader(source);
}
