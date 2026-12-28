import { isModuleUrl } from './module-url.ts';
import { caseFoldedEntryMap, filesIn, resolveLocalImport, runtimePrefix } from './inventory-paths.ts';
export { caseFoldedEntryMap, filesIn, resolveLocalImport } from './inventory-paths.ts';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse, type AnyNode, type Program } from 'acorn';
import { repositoryRoot, validationPath } from './paths.ts';
import { describeFile, sha256 } from './file-inputs.ts';
export { describeFile, sha256 } from './file-inputs.ts';
export { dependencyClosure } from './dependency-closure.ts';
import { isTestFile, isValidationTypeScriptSource } from './test-selection.ts';

const reviewedPluginEntryImport = /^import\(pathToFileURL\(path\.join\(directory,\s*(?:record|next)\.package\.manifest\.mediamanager\.entry\)\)\.href(?:\s*\+\s*'\?activation='\s*\+\s*randomUUID\(\))?\)$/u;

export const dependencyVariables = Object.freeze({
  postgres: 'MEDIAMANAGER_TEST_POSTGRES',
  nativeSqlite: 'MEDIAMANAGER_TEST_NATIVE_SQLITE',
  currentNativeSqlite: 'MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE',
  jellyfinWeb: 'MEDIAMANAGER_JELLYFIN_WEB_ROOT',
  embyWeb: 'MEDIAMANAGER_EMBY_WEB_ROOT',
  browser: 'MEDIAMANAGER_BROWSER_EXECUTABLE',
  nativeInstance: 'MEDIAMANAGER_TEST_NATIVE_INSTANCE',
  jellyfinDll: 'MEDIAMANAGER_JELLYFIN_DLL',
  dotnet: 'MEDIAMANAGER_DOTNET',
  alist: 'MEDIAMANAGER_ALIST_EXECUTABLE',
  webdav: 'MEDIAMANAGER_WEBDAV_EXECUTABLE',
  dvdReference: 'MEDIAMANAGER_TEST_DVD_REFERENCE',
  blurayReference: 'MEDIAMANAGER_TEST_BLURAY_REFERENCE',
});

const originalMediaSwitches = {
  dvdReference: 'MEDIAMANAGER_CI_DVD_REFERENCE',
  blurayReference: 'MEDIAMANAGER_CI_BLURAY_REFERENCE',
};

type NodeKey<T> = T extends unknown ? keyof T : never;
type SyntaxKeys = NodeKey<AnyNode>;
type SyntaxField<T> = T extends AnyNode ? SyntaxNode<T>
  : T extends readonly unknown[] ? { [I in keyof T]: SyntaxField<T[I]> } : T;
export type SyntaxNode<T extends AnyNode = AnyNode> = T extends unknown
  ? { [K in keyof T]: SyntaxField<T[K]> } & { [K in Exclude<SyntaxKeys, keyof T>]?: never }
  : never;
export type ChildNode = SyntaxNode | null | undefined;
function isSyntaxKind<K extends AnyNode['type']>(node: ChildNode, kinds: readonly K[]): node is Extract<SyntaxNode, { type: K }> {
  return node != null && (kinds as readonly string[]).includes(node.type);
}
function isFunctionNode(node: SyntaxNode) {
  return isSyntaxKind(node, ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
}
function hasName(names: ReadonlySet<string> | readonly string[], value: unknown): value is string {
  return typeof value === 'string' && ('has' in names ? names.has(value) : names.includes(value));
}
function importedName(node: ChildNode): string | undefined {
  return node?.type === 'Identifier' ? node.name : node?.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined;
}

interface SyntaxVisit { node: SyntaxNode; parent: SyntaxNode | null; ancestors: SyntaxNode[] }
interface DeclaredReference { logicalPath: string; dynamic: boolean; required: boolean; usage?: string }
interface UnresolvedSource { reason: string; kind?: string; specifier?: string; start?: number; end?: number }
interface DependencyAnalysis {
  declaredServices?: string[];
  importSpecifiers: { kind: string; specifier: string }[];
  unresolvedImports: UnresolvedSource[];
  unresolvedExecutables: UnresolvedSource[];
  tools: string[];
  environmentVariables: string[];
  testRegistrations: number;
  conditionalRegistration: boolean;
  referenceDeclarations: DeclaredReference[];
  fixtureSpecifiers: string[];
  literalFixtures?: string[];
  executionSources?: string[];
  repositoryInspections?: Inspection[];
}
interface Inspection { provider: string; entrypoint: string }
interface InspectionProvider { filename: string; entrypoints: Set<string> }
interface ImportedInspection extends InspectionProvider { namespace?: boolean; entrypoint?: string }

export function isSyntaxNode(node: unknown): node is SyntaxNode {
  return typeof node === 'object' && node !== null && 'type' in node && typeof node.type === 'string';
}

export function walkSyntax(node: unknown, visit: (node: SyntaxNode, parent: SyntaxNode | null, ancestors: SyntaxNode[]) => void,
  parent: SyntaxNode | null = null, ancestors: SyntaxNode[] = []) {
  if (!node || typeof node !== 'object') return;
  const current = isSyntaxNode(node) ? node : parent;
  if (current && current === node) visit(current, parent, ancestors);
  for (const [key, value] of Object.entries(node)) {
    if (['start', 'end', 'loc', 'range'].includes(key)) continue;
    if (Array.isArray(value)) {
      for (const child of value) walkSyntax(child, visit, current, current ? [...ancestors, current] : ancestors);
    } else if (value && typeof value === 'object') walkSyntax(value, visit, current, current ? [...ancestors, current] : ancestors);
  }
}

function staticString(node: ChildNode): string | null {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
  }
  if (node?.type === 'BinaryExpression' && node.operator === '+') {
    const left = staticString(node.left); const right = staticString(node.right);
    return left === null || right === null ? null : left + right;
  }
  return null;
}

function staticSpecifier(node: ChildNode): string | null {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
  }
  return null;
}

function memberName(node: ChildNode): string | null {
  if (node?.type !== 'MemberExpression') return null;
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  return staticString(node.property);
}

function propertyKeyName(property: ChildNode): string | null {
  if (property?.type !== 'Property') return null;
  if (!property.computed && property.key?.type === 'Identifier') return property.key.name;
  return staticString(property.key);
}

function patternBinds(pattern: ChildNode, name: string): boolean {
  if (!pattern) return false;
  if (pattern.type === 'Identifier') return pattern.name === name;
  if (pattern.type === 'AssignmentPattern') return patternBinds(pattern.left, name);
  if (pattern.type === 'RestElement') return patternBinds(pattern.argument, name);
  if (pattern.type === 'ArrayPattern') return pattern.elements.some(element => patternBinds(element, name));
  if (pattern.type === 'ObjectPattern') return pattern.properties.some(property =>
    patternBinds(property.type === 'RestElement' ? property.argument : property.value, name));
  return false;
}

function localSpecifier(specifier: string) {
  return specifier.startsWith('@mediamanager/plugin-sdk/') || specifier.startsWith(runtimePrefix)
    || /^(?:\.{1,2}[\\/]|[\\/]|[A-Za-z]:[\\/]|file:)/u.test(specifier);
}

function referenceDeclarations(source: string, nodes: SyntaxVisit[]) {
  const declarations = new Map<string, DeclaredReference>();
  const callName = (node: SyntaxNode) => node.callee?.type === 'Identifier' ? node.callee.name : memberName(node.callee);
  const readers = new Set(['readFile', 'readFileSync', 'openSync', 'SqliteDatabase']);
  const reader = (node: ChildNode): boolean => node?.type === 'Identifier' && readers.has(node.name)
    || node?.type === 'MemberExpression' && (hasName(readers, memberName(node))
      || hasName(['call', 'apply'], memberName(node)) && reader(node.object))
    || node?.type === 'CallExpression' && node.callee?.type === 'MemberExpression'
      && memberName(node.callee) === 'bind' && reader(node.callee.object);
  for (let changed = true; changed;) {
    changed = false;
    const add = (name: string) => { if (!readers.has(name)) { readers.add(name); changed = true; } };
    for (const { node } of nodes) {
      if (node.type === 'ImportSpecifier' && hasName(readers, importedName(node.imported))) add(node.local.name);
      const target = node.type === 'VariableDeclarator' ? node.id
        : node.type === 'AssignmentPattern' ? node.left : node.type === 'AssignmentExpression' ? node.left : null;
      const value = node.type === 'VariableDeclarator' ? node.init
        : isSyntaxKind(node, ['AssignmentPattern', 'AssignmentExpression']) ? node.right : null;
      if (target?.type === 'Identifier' && reader(value)) add(target.name);
      if (target?.type === 'ObjectPattern') for (const property of target.properties) {
        if (hasName(readers, propertyKeyName(property)) && property.value?.type === 'Identifier') add(property.value.name);
      }
    }
  }
  const readsFiles = nodes.some(({ node }) => isSyntaxKind(node, ['CallExpression', 'NewExpression']) && reader(node.callee)
    || node.type === 'CallExpression' && node.arguments.some(argument => reader(argument)));
  for (const { node, ancestors } of nodes) {
    const value = staticString(node) ?? (node.type === 'TemplateLiteral' ? source.slice(node.start + 1, node.end - 1) : null);
    if (value == null || !/^(?:\.\.\/)*\.test-input\//u.test(value)) continue;
    const calls = ancestors.filter(parent => isSyntaxKind(parent, ['CallExpression', 'NewExpression']));
    const read = calls.some(call => hasName(['readFile', 'readFileSync', 'openSync', 'SqliteDatabase'], callName(call)));
    const output = !read && calls.some(call => hasName(['writeFile', 'writeFileSync'], callName(call)));
    const assertion = calls.some(call => call.callee?.type === 'MemberExpression'
      && call.callee.object?.type === 'Identifier' && call.callee.object.name === 'assert');
    const logicalPath = value.replace(/^(?:\.\.\/)+/u, ''), required = readsFiles && (read || !output && !assertion);
    const previous = declarations.get(logicalPath);
    declarations.set(logicalPath, { logicalPath, dynamic: /\$\{|[?*]/u.test(logicalPath),
      required: required || previous?.required === true,
      ...(!required && output && (!previous || previous.usage === 'output-declaration') ? { usage: 'output-declaration' } : {}) });
  }
  return [...declarations.values()];
}

function testRegistrationCalls(nodes: SyntaxVisit[], syntax: SyntaxNode<Program>) {
  const exportedNames = new Set(['test', 'it', 'describe', 'suite']);
  const candidates = new Set(exportedNames), bindings = new WeakMap();
  const functions = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
  const scopeTypes = new Set(['Program', 'BlockStatement', 'StaticBlock', 'CatchClause',
    'SwitchStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', ...functions]);
  if (!nodes.some(({ node }) => node.type === 'ImportDeclaration' && node.source.value === 'node:test'
    || node.type === 'CallExpression' && node.callee?.type === 'Identifier' && exportedNames.has(node.callee.name))) return [];
  for (const { node } of nodes) if (node.type === 'ImportDeclaration' && node.source.value === 'node:test') {
    for (const specifier of node.specifiers) candidates.add(specifier.local.name);
  }
  const bind = (scope: ChildNode, name: string, kind: string) => {
    if (!scope || !candidates.has(name)) return;
    if (!bindings.has(scope)) bindings.set(scope, new Map());
    bindings.get(scope).set(name, kind);
  };
  const bindPattern = (scope: ChildNode, pattern: ChildNode) => {
    for (const name of candidates) if (patternBinds(pattern, name)) bind(scope, name, 'ordinary');
  };
  for (const { node, parent, ancestors } of nodes) {
    if (!isSyntaxKind(node, ['ImportDeclaration', 'VariableDeclarator', 'ClassDeclaration', 'CatchClause'])
      && !isFunctionNode(node)) continue;
    const scope = ancestors.findLast(ancestor => scopeTypes.has(ancestor.type));
    if (node.type === 'ImportDeclaration') {
      for (const specifier of node.specifiers) bind(syntax, specifier.local.name, node.source.value === 'node:test'
        ? specifier.type === 'ImportNamespaceSpecifier' ? 'namespace'
          : specifier.type === 'ImportDefaultSpecifier' || hasName(exportedNames, specifier.imported?.name) ? 'registrar' : 'ordinary'
        : 'ordinary');
    } else if (node.type === 'VariableDeclarator') {
      bindPattern(parent?.kind === 'var' ? ancestors.findLast(ancestor => ancestor.type === 'Program' || isFunctionNode(ancestor)) : scope, node.id);
    } else if (isFunctionNode(node)) {
      if (node.type === 'FunctionDeclaration') bindPattern(scope, node.id);
      bindPattern(node, node.id);
      for (const parameter of node.params) bindPattern(node, parameter);
    } else if (node.type === 'ClassDeclaration') bindPattern(scope, node.id);
    else if (node.type === 'CatchClause') bindPattern(node, node.param);
  }
  const binding = (name: string, ancestors: SyntaxNode[]) => {
    for (let index = ancestors.length - 1; index >= 0; index--) {
      const scope = bindings.get(ancestors[index]);
      if (scope?.has(name)) return scope.get(name);
    }
    return exportedNames.has(name) ? 'registrar' : null;
  };
  return nodes.filter(({ node, ancestors }) => {
    if (node.type !== 'CallExpression') return false;
    const callee = node.callee;
    if (callee?.type === 'Identifier') return binding(callee.name, ancestors) === 'registrar';
    if (callee?.type !== 'MemberExpression' || callee.object?.type !== 'Identifier') return false;
    const kind = binding(callee.object.name, ancestors), member = memberName(callee);
    return kind === 'namespace' && hasName(exportedNames, member)
      || kind === 'registrar' && hasName(['only', 'skip', 'todo'], member);
  });
}

// These modules expose both repository-scanning entrypoints and ordinary
// helpers. Importing describeFile or parseTapSummary does not invoke a scanner.
const repositoryInspectionEntrypoints = new Map([
  ['tools/validation/inventory.ts', new Set(['inventory'])],
  ['tools/validation/inputs.ts', new Set(['captureInputIdentity'])],
  ['tools/validation/run.ts', new Set(['main'])],
  ['tools/ci/run.ts', new Set(['main'])],
]);

// The JavaScript entry re-exports this TypeScript provider for existing recorders.
const inspectionProviderPath = (filename: string) => filename === 'tools/validation/inventory.js' ? 'tools/validation/inventory.ts' : filename;

function repositoryInspectionUses(nodes: SyntaxVisit[], syntax: SyntaxNode<Program>, sourcePath: string | undefined, requireNames: Set<string>): Inspection[] {
  // Provider definitions belong to their named entrypoints. CLI callers bind
  // the executed source separately below instead of inheriting every export.
  if (!sourcePath || repositoryInspectionEntrypoints.has(inspectionProviderPath(sourcePath))) return [];
  const provider = (specifier: unknown) => {
    if (typeof specifier !== 'string' || !specifier.startsWith('.')) return null;
    const filename = inspectionProviderPath(path.posix.normalize(path.posix.join(path.posix.dirname(sourcePath), specifier)));
    const entrypoints = repositoryInspectionEntrypoints.get(filename);
    return entrypoints ? { filename, entrypoints } : null;
  };
  const imports = new Map<string, ImportedInspection>(), uses = new Map<string, Inspection>();
  const add = (origin: InspectionProvider, entrypoint?: string | null) => {
    for (const name of entrypoint == null ? origin.entrypoints : [entrypoint]) {
      uses.set(origin.filename + ':' + name, { provider: origin.filename, entrypoint: name });
    }
  };
  for (const { node } of nodes) {
    if (node.type === 'ImportDeclaration') {
      const origin = provider(node.source.value);
      if (!origin) continue;
      for (const specifier of node.specifiers) {
        if (specifier.type === 'ImportNamespaceSpecifier') imports.set(specifier.local.name, { ...origin, namespace: true });
        else if (specifier.type === 'ImportSpecifier' && hasName(origin.entrypoints, importedName(specifier.imported))) {
          imports.set(specifier.local.name, { ...origin, entrypoint: importedName(specifier.imported)! });
        }
      }
    } else if (node.type === 'ImportExpression' || node.type === 'CallExpression' && (
      node.callee?.type === 'Identifier' && requireNames.has(node.callee.name)
      || node.callee?.type === 'MemberExpression' && memberName(node.callee) === 'require')) {
      const origin = provider(staticSpecifier(node.source ?? node.arguments[0]));
      if (origin) add(origin);
    } else if (isSyntaxKind(node, ['ExportNamedDeclaration', 'ExportAllDeclaration']) && node.source) {
      const origin = provider(node.source.value);
      if (!origin) continue;
      if (node.type === 'ExportAllDeclaration') add(origin);
      else for (const specifier of node.specifiers) {
        const name = importedName(specifier.local);
        if (hasName(origin.entrypoints, name)) add(origin, name);
      }
    }
  }
  const result = () => [...uses.values()].sort((left, right) => left.provider.localeCompare(right.provider) || left.entrypoint.localeCompare(right.entrypoint));
  if (!imports.size) return result();
  const functions = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
  const scopeTypes = new Set(['Program', 'BlockStatement', 'StaticBlock', 'CatchClause',
    'SwitchStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', ...functions]);
  const bindings = new WeakMap();
  const bind = (scope: ChildNode, name: string, value: ImportedInspection | null = null) => {
    if (!scope || !imports.has(name)) return;
    if (!bindings.has(scope)) bindings.set(scope, new Map());
    bindings.get(scope).set(name, value);
  };
  const bindPattern = (scope: ChildNode, pattern: ChildNode) => {
    for (const name of imports.keys()) if (patternBinds(pattern, name)) bind(scope, name);
  };
  for (const { node, parent, ancestors } of nodes) {
    const scope = ancestors.findLast(ancestor => scopeTypes.has(ancestor.type));
    if (node.type === 'ImportDeclaration') {
      for (const specifier of node.specifiers) bind(syntax, specifier.local.name, imports.get(specifier.local.name));
    } else if (node.type === 'VariableDeclarator') {
      bindPattern(parent?.kind === 'var' ? ancestors.findLast(ancestor => ancestor.type === 'Program' || isFunctionNode(ancestor)) : scope, node.id);
    } else if (isFunctionNode(node)) {
      if (node.type === 'FunctionDeclaration') bindPattern(scope, node.id);
      bindPattern(node, node.id);
      for (const parameter of node.params) bindPattern(node, parameter);
    } else if (node.type === 'ClassDeclaration') bindPattern(scope, node.id);
    else if (node.type === 'CatchClause') bindPattern(node, node.param);
  }
  const binding = (name: string, ancestors: SyntaxNode[]) => {
    for (let index = ancestors.length - 1; index >= 0; index--) {
      const scope = bindings.get(ancestors[index]);
      if (scope?.has(name)) return scope.get(name);
    }
    return null;
  };
  for (const { node, parent, ancestors } of nodes) {
    // An explicitly forwarded or dynamic namespace retains its scanning
    // capability. Pure static members do not acquire unrelated entrypoints.
    if (node.type !== 'Identifier' || !imports.has(node.name)
      || isSyntaxKind(parent, ['ImportSpecifier', 'ImportNamespaceSpecifier'])
      || parent?.type === 'Property' && parent.key === node && parent.value !== node && !parent.computed
      || parent?.type === 'MemberExpression' && parent.property === node && !parent.computed) continue;
    const origin = binding(node.name, ancestors);
    if (!origin) continue;
    if (!origin.namespace) { add(origin, origin.entrypoint); continue; }
    if (parent?.type === 'MemberExpression' && parent.object === node) {
      const name = memberName(parent);
      if (name === null || origin.entrypoints.has(name)) add(origin, name);
    } else if (parent?.type === 'VariableDeclarator' && parent.init === node && parent.id.type === 'ObjectPattern') {
      for (const property of parent.id.properties) {
        const name = propertyKeyName(property);
        if (name === null || origin.entrypoints.has(name)) add(origin, name);
      }
    } else add(origin);
  }
  return result();
}

function inactivePlatformBranches(nodes: SyntaxVisit[], platform: NodeJS.Platform) {
  const inactive = new WeakSet<SyntaxNode>();
  // Only fold direct comparisons against Node's global. A shadowed binding
  // or an unknown condition keeps both branches in the dependency inventory.
  const shadowed = nodes.some(({ node }) => patternBinds(node.id, 'process') || patternBinds(node.local, 'process')
    || patternBinds(node.param, 'process') || node.params?.some(parameter => patternBinds(parameter, 'process'))
    || patternBinds(node.left, 'process'));
  if (shadowed) return inactive;
  for (const { node } of nodes) {
    if (node.type !== 'IfStatement' && node.type !== 'ConditionalExpression') continue;
    const test = node.test;
    if (test.type !== 'BinaryExpression' || !['===', '!=='].includes(test.operator)) continue;
    const isPlatform = (operand: SyntaxNode) => operand.object?.type === 'Identifier' && operand.object.name === 'process'
      && memberName(operand) === 'platform';
    const name = isPlatform(test.left) ? staticString(test.right) : isPlatform(test.right) ? staticString(test.left) : null;
    if (name === null) continue;
    const matches = test.operator === '===' ? name === platform : name !== platform;
    const unreachable = matches ? node.alternate : node.consequent;
    if (unreachable) inactive.add(unreachable);
  }
  return inactive;
}

export function parseValidationModule(source: string, sourcePath?: string) {
  const script = /\.[cm]?ts$/u.test(sourcePath ?? '') ? stripTypeScriptTypes(source) : source;
  return parse(script, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
}

export function analyzeJavaScriptDependencies(source: string, { sourcePath, platform = process.platform }: { sourcePath?: string; platform?: NodeJS.Platform } = {}): DependencyAnalysis {
  let syntax: SyntaxNode<Program>;
  try {
    syntax = parseValidationModule(source, sourcePath) as SyntaxNode<Program>;
  } catch (error) {
    return { importSpecifiers: [], unresolvedImports: [{ kind: 'parse', reason: error instanceof Error ? error.message : String(error) }],
      unresolvedExecutables: [], tools: [], environmentVariables: [], testRegistrations: 0,
      conditionalRegistration: true, referenceDeclarations: [], fixtureSpecifiers: [], executionSources: [], repositoryInspections: [] };
  }
  const imports = new Map<string, { kind: string; specifier: string }>();
  const fixtureSpecifiers = new Set<string>();
  const unresolved = new Map<string, UnresolvedSource>();
  const unresolvedExecutables = new Map<string, UnresolvedSource>();
  const executionSources = new Set<string>();
  const tools = new Set<string>();
  const environmentVariables = new Set<string>();
  const nodes: SyntaxVisit[] = [];
  walkSyntax(syntax, (node, parent, ancestors) => nodes.push({ node, parent, ancestors }));
  const literalFixtures = new Set<string>();
  for (const { node } of nodes) {
    if (node.type === 'Literal' && typeof node.value === 'string'
      && /^(?:\.\.?\/)+fixtures\/[^"'\r\n]*\.json$/u.test(node.value)) literalFixtures.add(node.value);
  }
  const inactiveBranches = inactivePlatformBranches(nodes, platform);
  const toolReachable = (node: SyntaxNode, ancestors: SyntaxNode[]) => !inactiveBranches.has(node) && !ancestors.some(parent => inactiveBranches.has(parent));
  const mediaExecutableArguments = new WeakSet();
  if (sourcePath === 'src/media-execution/process.js' || sourcePath === 'src/media-execution/process.ts') {
    const launcher = syntax.body.find(node => node.type === 'ExportNamedDeclaration'
      && node.declaration?.type === 'FunctionDeclaration' && node.declaration.id.name === 'startMediaProcess')?.declaration;
    for (const { node, ancestors } of nodes) {
      if (node.type !== 'Identifier') continue;
      const owner = ancestors.findLast(parent => isSyntaxKind(parent, ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']));
      if (launcher && owner === launcher && owner.params?.[0]?.type === 'Identifier'
        && owner.params?.[0].name === node.name) mediaExecutableArguments.add(node);
    }
  }
  const shadowedUrl = nodes.some(({ node }) =>
    node.type === 'VariableDeclarator' && patternBinds(node.id, 'URL')
    || isSyntaxKind(node, ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])
      && (patternBinds(node.id, 'URL') || node.params.some(parameter => patternBinds(parameter, 'URL')))
    || isSyntaxKind(node, ['ClassDeclaration', 'ClassExpression']) && patternBinds(node.id, 'URL')
    || node.type === 'CatchClause' && patternBinds(node.param, 'URL')
    || isSyntaxKind(node, ['ImportSpecifier', 'ImportDefaultSpecifier', 'ImportNamespaceSpecifier']) && node.local.name === 'URL'
    || isSyntaxKind(node, ['AssignmentExpression', 'UpdateExpression']) && (
      patternBinds(node.left ?? node.argument, 'URL') || (node.left ?? node.argument)?.type === 'MemberExpression'
        && (node.left ?? node.argument)?.object?.type === 'Identifier' && (node.left ?? node.argument)?.object?.name === 'globalThis'
        && memberName(node.left ?? node.argument) === 'URL')
    || node.type === 'VariableDeclarator' && node.init?.type === 'MetaProperty' && node.init.meta?.name === 'import'
    || node.type === 'CallExpression' && node.arguments.some(argument => argument.type === 'MetaProperty' && argument.meta?.name === 'import')
    || isSyntaxKind(node, ['AssignmentExpression', 'UpdateExpression'])
      && (node.left ?? node.argument)?.type === 'MemberExpression' && (node.left ?? node.argument)?.object?.type === 'MetaProperty'
      && (node.left ?? node.argument)?.object?.meta?.name === 'import');
  const declarationLists = new Map<string, SyntaxNode[]>();
  for (const { node, parent } of nodes) {
    if (node.type !== 'VariableDeclarator' || node.id.type !== 'Identifier' || parent?.type !== 'VariableDeclaration'
      || parent.kind !== 'const') continue;
    if (!declarationLists.has(node.id.name)) declarationLists.set(node.id.name, []);
    declarationLists.get(node.id.name)!.push(node);
  }
  const createRequireNames = new Set(['createRequire']);
  const moduleNamespaces = new Set();
  const launchers = new Map();
  const childProcessNamespaces = new Set();
  const unsupportedExecutionNames = new Set();
  const unsafeRuntimeLoads = [];
  const processNamespaces = new Set(['process']);
  const runtimeModuleMembers = new Set(['getBuiltinModule', 'binding', '_linkedBinding', 'dlopen']);
  const workerNames = new Set();
  const realpathNames = new Set();
  const validationExecutableNames = new Set(['validationExecutable']);
  for (const { node } of nodes) {
    if (node.type !== 'ImportDeclaration') continue;
    const moduleName = String(node.source.value).replace(/^node:/u, '');
    if (moduleName === 'process') for (const specifier of node.specifiers) {
      if (specifier.type !== 'ImportSpecifier' || specifier.imported.name === 'default') {
        processNamespaces.add(specifier.local.name);
      } else if (hasName(runtimeModuleMembers, specifier.imported.name)) unsafeRuntimeLoads.push(specifier);
    }
    if (['cluster', 'vm', 'inspector', 'repl'].includes(moduleName)) unsafeRuntimeLoads.push(node);
    if (moduleName === 'worker_threads') {
      if (node.specifiers.some(specifier => specifier.type !== 'ImportSpecifier'
        || !hasName(['Worker', 'MessageChannel', 'parentPort', 'workerData', 'isMainThread', 'threadId'], specifier.imported.name))) unsafeRuntimeLoads.push(node);
      for (const specifier of node.specifiers) if (specifier.type === 'ImportSpecifier' && specifier.imported.name === 'Worker') workerNames.add(specifier.local.name);
    }
    for (const specifier of node.specifiers) {
      if (['fs', 'fs/promises'].includes(moduleName) && specifier.type === 'ImportSpecifier'
        && hasName(['realpath', 'realpathSync'], specifier.imported.name)) realpathNames.add(specifier.local.name);
      if (moduleName === 'module' && specifier.type === 'ImportSpecifier' && specifier.imported.name === 'createRequire') {
        createRequireNames.add(specifier.local.name);
      } else if (moduleName === 'module'
        && (specifier.type === 'ImportNamespaceSpecifier' || specifier.type === 'ImportDefaultSpecifier')) {
        moduleNamespaces.add(specifier.local.name);
      }
      if (moduleName === 'child_process' && specifier.type === 'ImportSpecifier'
        && hasName(['spawn', 'spawnSync', 'execFile', 'execFileSync'], specifier.imported.name)) {
        launchers.set(specifier.local.name, specifier.imported.name);
      } else if (moduleName === 'child_process' && specifier.type === 'ImportSpecifier'
        && hasName(['exec', 'execSync', 'fork'], specifier.imported.name)) {
        unsupportedExecutionNames.add(specifier.local.name);
      } else if (moduleName === 'child_process'
        && (specifier.type === 'ImportNamespaceSpecifier' || specifier.type === 'ImportDefaultSpecifier')) {
        childProcessNamespaces.add(specifier.local.name);
      }
      if (specifier.type === 'ImportSpecifier' && specifier.imported.name === 'validationExecutable') {
        validationExecutableNames.add(specifier.local.name);
      }
      if (moduleName === 'module' && specifier.type === 'ImportSpecifier'
        && hasName(['register', 'registerHooks'], specifier.imported.name)) unsupportedExecutionNames.add(specifier.local.name);
    }
  }
  const requiredModule = (node: ChildNode) => node?.type === 'CallExpression' && node.callee?.type === 'Identifier'
    && node.callee.name === 'require' && hasName(['child_process', 'node:child_process'], staticSpecifier(node.arguments[0]));
  const importedModule = (node: ChildNode) => {
    const expression = node?.type === 'AwaitExpression' ? node.argument : node;
    return expression?.type === 'ImportExpression'
      && hasName(['child_process', 'node:child_process'], staticSpecifier(expression.source));
  };
  for (const { node } of nodes) {
    if (node.type !== 'VariableDeclarator') continue;
    if (requiredModule(node.init) || importedModule(node.init)) {
      if (node.id.type === 'Identifier') childProcessNamespaces.add(node.id.name);
      if (node.id.type === 'ObjectPattern') {
        for (const property of node.id.properties) {
          const capability = propertyKeyName(property);
          const binding = property.value?.type === 'Identifier' ? property.value.name : null;
          if (binding && hasName(['spawn', 'spawnSync', 'execFile', 'execFileSync'], capability)) {
            launchers.set(binding, capability);
          } else if (binding && hasName(['exec', 'execSync', 'fork'], capability)) {
            unsupportedExecutionNames.add(binding);
          }
        }
      }
    }
    if (node.id.type === 'Identifier' && node.init?.type === 'MemberExpression'
      && (requiredModule(node.init.object) || importedModule(node.init.object))
      && hasName(['spawn', 'spawnSync', 'execFile', 'execFileSync'], memberName(node.init))) {
      launchers.set(node.id.name, memberName(node.init));
    } else if (node.id.type === 'Identifier' && node.init?.type === 'MemberExpression'
      && (requiredModule(node.init.object) || importedModule(node.init.object))
      && hasName(['exec', 'execSync', 'fork'], memberName(node.init))) {
      unsupportedExecutionNames.add(node.id.name);
    }
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, declarations] of declarationLists) {
      if (declarations.length !== 1 || launchers.has(name)) continue;
      const init = declarations[0].init;
      if (init?.type === 'Identifier' && launchers.has(init.name)) {
        launchers.set(name, launchers.get(init.name)); changed = true;
      } else if (init?.type === 'MemberExpression' && init.object?.type === 'Identifier'
        && childProcessNamespaces.has(init.object.name)
        && hasName(['spawn', 'spawnSync', 'execFile', 'execFileSync'], memberName(init))) {
        launchers.set(name, memberName(init)); changed = true;
      }
    }
  }
  for (const { node } of nodes) {
    if (node.type !== 'VariableDeclarator' || node.init?.type !== 'CallExpression'
      || node.init.callee?.type !== 'Identifier' || node.init.callee.name !== 'require'
      || !hasName(['module', 'node:module'], staticSpecifier(node.init.arguments[0]))) continue;
    if (node.id.type === 'Identifier') moduleNamespaces.add(node.id.name);
    if (node.id.type === 'ObjectPattern') {
      for (const property of node.id.properties) {
        if (propertyKeyName(property) !== 'createRequire') continue;
        if (property.value?.type === 'Identifier') createRequireNames.add(property.value.name);
      }
    }
  }
  for (const { node } of nodes) {
    if (node.type !== 'VariableDeclarator' || node.id.type !== 'ObjectPattern'
      || node.init?.type !== 'Identifier' || !moduleNamespaces.has(node.init.name)) continue;
    for (const property of node.id.properties) {
      if (propertyKeyName(property) === 'createRequire' && property.value?.type === 'Identifier') {
        createRequireNames.add(property.value.name);
      }
    }
  }
  const isCreateRequireCall = (node: ChildNode): node is SyntaxNode<Extract<AnyNode, { type: 'CallExpression' }>> => node?.type === 'CallExpression'
    && (node.callee.type === 'Identifier' && createRequireNames.has(node.callee.name)
      || node.callee.type === 'MemberExpression' && node.callee.object?.type === 'Identifier'
        && moduleNamespaces.has(node.callee.object.name) && memberName(node.callee) === 'createRequire');
  const importerCreateRequire = (node: ChildNode) => isCreateRequireCall(node) && node.arguments.length === 1
    && node.arguments[0]?.type === 'MemberExpression' && !node.arguments[0].computed
    && node.arguments[0].object?.type === 'MetaProperty' && node.arguments[0].object.meta?.name === 'import'
    && node.arguments[0].object.property?.name === 'meta' && node.arguments[0].property?.name === 'url';
  const requireNames = new Set(['require']);
  const unsafeRequireNames = new Set();
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, declarations] of declarationLists) {
      if (declarations.length !== 1) continue;
      const init = declarations[0].init;
      const createRequireAlias = init?.type === 'Identifier' && createRequireNames.has(init.name)
        || init?.type === 'MemberExpression' && init.object?.type === 'Identifier'
          && moduleNamespaces.has(init.object.name) && memberName(init) === 'createRequire';
      if (createRequireAlias && !createRequireNames.has(name)) {
        createRequireNames.add(name); changed = true;
      }
      const moduleRequire = init?.type === 'MemberExpression' && init.object?.type === 'Identifier'
        && init.object.name === 'module' && memberName(init) === 'require';
      const boundModuleRequire = init?.type === 'CallExpression' && init.callee?.type === 'MemberExpression'
        && memberName(init.callee) === 'bind' && init.callee.object?.type === 'MemberExpression'
        && init.callee.object.object?.type === 'Identifier' && init.callee.object.object.name === 'module'
        && memberName(init.callee.object) === 'require';
      if (!unsafeRequireNames.has(name) && (isCreateRequireCall(init) && !importerCreateRequire(init)
        || init?.type === 'Identifier' && unsafeRequireNames.has(init.name))) {
        unsafeRequireNames.add(name); changed = true;
      } else if (!requireNames.has(name) && (importerCreateRequire(init) || init?.type === 'Identifier'
        && requireNames.has(init.name) || moduleRequire || boundModuleRequire)) {
        requireNames.add(name); changed = true;
      }
    }
    for (const { node } of nodes) {
      if (node.type !== 'VariableDeclarator' || node.id.type !== 'ObjectPattern'
        || node.init?.type !== 'Identifier' || node.init.name !== 'module') continue;
      for (const property of node.id.properties) {
        if (propertyKeyName(property) !== 'require') continue;
        const binding = property.value?.type === 'Identifier' ? property.value.name : null;
        if (binding && !requireNames.has(binding)) { requireNames.add(binding); changed = true; }
      }
    }
  }
  const addSource = (sourceNode: ChildNode, kind: string, node: SyntaxNode) => {
    let specifier = staticSpecifier(sourceNode);
    // The compiled entry point loads Node's type-stripped tools via module-relative
    // URLs. Only record paths with the same resolution as a literal ESM import.
    if (specifier === null && node.type === 'ImportExpression' && !shadowedUrl
      && sourceNode?.type === 'MemberExpression' && !sourceNode.computed && sourceNode.property.name === 'href') {
      const url = sourceNode.object;
      if (url.type === 'NewExpression' && url.callee.type === 'Identifier' && url.callee.name === 'URL'
        && url.arguments.length === 2 && isModuleUrl(url.arguments[1])) {
        const relative = staticSpecifier(url.arguments[0]);
        if (relative && /^\.{1,2}\/[A-Za-z0-9._/-]+$/u.test(relative)) specifier = relative;
      }
    }
    if (specifier && specifier.replace(/^node:/u, '') === 'worker_threads' && node.type !== 'ImportDeclaration') {
      unresolved.set(`worker-load:${node.start}:${node.end}`, { kind: 'worker', reason: 'unsupported-worker-module-load', start: node.start, end: node.end });
      return;
    }
    if (specifier === null) {
      if ((sourcePath === 'src/plugins/host.js' || sourcePath === 'src/plugins/host.ts') && node.type === 'ImportExpression'
        && reviewedPluginEntryImport.test(source.slice(node.start, node.end))) return;
      const value = { kind, reason: 'non-static-specifier', start: node.start, end: node.end };
      unresolved.set(`${kind}:${node.start}:${node.end}`, value);
    } else if (localSpecifier(specifier)) {
      imports.set(`${kind}:${specifier}`, { kind, specifier });
    } else if (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(specifier) && !specifier.startsWith('node:')) {
      const value = { kind, specifier, reason: 'unsupported-url-specifier', start: node.start, end: node.end };
      unresolved.set(`${kind}:${node.start}:${node.end}`, value);
    }
  };
  const unresolvedCapability = (kind: string, node: SyntaxNode, reason: string) => {
    const value = { kind, reason, start: node.start, end: node.end };
    unresolved.set(`${kind}:${node.start}:${node.end}:${reason}`, value);
  };
  const isProcessNamespace = (node: ChildNode): boolean => node?.type === 'Identifier' && processNamespaces.has(node.name)
    || node?.type === 'MemberExpression' && node.object?.type === 'Identifier'
      && node.object.name === 'globalThis' && memberName(node) === 'process'
    || node?.type === 'MemberExpression' && memberName(node) === 'default' && isProcessNamespace(node.object)
    || node?.type === 'CallExpression' && node.callee?.type === 'Identifier' && requireNames.has(node.callee.name)
      && hasName(['process', 'node:process'], staticSpecifier(node.arguments[0]))
    || node?.type === 'ImportExpression' && hasName(['process', 'node:process'], staticSpecifier(node.source))
    || node?.type === 'AwaitExpression' && isProcessNamespace(node.argument);
  // Follow process receivers so ordinary data fields such as report.binding
  // do not become unresolved executable dependencies.
  for (let changed = true; changed;) {
    changed = false;
    for (const { node } of nodes) {
      const target = node.type === 'VariableDeclarator' ? node.id : node.type === 'AssignmentExpression' ? node.left : null;
      const value = node.type === 'VariableDeclarator' ? node.init : node.type === 'AssignmentExpression' ? node.right : null;
      const names = target?.type === 'Identifier' && isProcessNamespace(value) ? [target.name]
        : target?.type === 'ObjectPattern' && value?.type === 'Identifier' && value.name === 'globalThis'
          ? target.properties.filter(property => propertyKeyName(property) === 'process' && property.value?.type === 'Identifier')
            .flatMap(property => property.value?.type === 'Identifier' ? [property.value.name] : []) : [];
      for (const name of names) if (name && !processNamespaces.has(name)) { processNamespaces.add(name); changed = true; }
    }
  }
  for (const { node } of nodes) {
    const target = node.type === 'VariableDeclarator' ? node.id : node.type === 'AssignmentExpression' ? node.left : null;
    const value = node.type === 'VariableDeclarator' ? node.init : node.type === 'AssignmentExpression' ? node.right : null;
    if (target?.type === 'ObjectPattern' && isProcessNamespace(value)) for (const property of target.properties) {
      if (hasName(runtimeModuleMembers, propertyKeyName(property))) unresolvedCapability('runtime-module', property, 'runtime-module-capability');
    }
  }
  for (const node of unsafeRuntimeLoads) unresolvedCapability('runtime-module', node, 'unsupported-execution-runtime');
  for (const [name, declarations] of declarationLists) {
    if (declarations.length < 2) continue;
    const requireAmbiguity = declarations.some(({ init }) => isCreateRequireCall(init)
      || init?.type === 'Identifier' && (requireNames.has(init.name) || createRequireNames.has(init.name))
      || init?.type === 'MemberExpression' && hasName(['require', 'createRequire'], memberName(init)));
    const launcherAmbiguity = declarations.some(({ init }) => init?.type === 'Identifier' && launchers.has(init.name)
      || init?.type === 'MemberExpression' && hasName(['spawn', 'spawnSync', 'execFile', 'execFileSync'], memberName(init)));
    if (requireAmbiguity) unresolvedCapability('require', declarations[0], `ambiguous-scope-capability:${name}`);
    if (launcherAmbiguity) unresolvedExecutables.set(`ambiguous:${name}`,
      { reason: `ambiguous-scope-capability:${name}`, start: declarations[0].start, end: declarations[0].end });
  }
  const environmentBindings = new Map<string, string>();
  const environmentMember = (node: ChildNode) => node?.type === 'MemberExpression'
    && node.object?.type === 'MemberExpression' && node.object.object?.type === 'Identifier'
    && node.object.object.name === 'process' && memberName(node.object) === 'env'
    ? memberName(node) : null;
  for (const { node } of nodes) {
    const variable = environmentMember(node);
    if (variable && /^[A-Z][A-Z0-9_]+$/u.test(variable)) environmentVariables.add(variable);
    if (node.type !== 'VariableDeclarator' || node.id.type !== 'ObjectPattern'
      || node.init?.type !== 'MemberExpression' || node.init.object?.type !== 'Identifier'
      || node.init.object.name !== 'process' || memberName(node.init) !== 'env') continue;
    for (const property of node.id.properties) {
      const variableName = propertyKeyName(property);
      const binding = property.value?.type === 'Identifier' ? property.value.name : null;
      if (binding && variableName) {
        environmentBindings.set(binding, variableName); environmentVariables.add(variableName);
      }
    }
  }
  for (const { node, parent, ancestors } of nodes) {
    const objectPatternBinding = parent?.type === 'Property' && parent.value === node
      && ancestors.at(-2)?.type === 'ObjectPattern';
    if (node.type === 'Identifier' && ['eval', 'Function'].includes(node.name)) {
      const propertyKey = parent?.type === 'Property' && parent.key === node && parent.value !== node && !parent.computed
        || parent?.type === 'MemberExpression' && parent.property === node && !parent.computed;
      if (!propertyKey) unresolvedCapability('dynamic-code', node, 'dynamic-code-evaluation');
    }
    if (node.type === 'MemberExpression'
      && isProcessNamespace(node.object) && hasName(runtimeModuleMembers, memberName(node))) {
      unresolvedCapability('runtime-module', node, 'runtime-module-capability');
    }
    if (node.type === 'MemberExpression' && node.object?.type === 'Identifier' && node.object.name === 'process'
      && memberName(node) === 'execve') {
      unresolvedExecutables.set(`execve:${node.start}:${node.end}`,
        { reason: 'unsupported-process-execve', start: node.start, end: node.end });
    }
    if (node.type === 'MemberExpression' && (node.object?.type === 'Identifier'
      && (childProcessNamespaces.has(node.object.name) || moduleNamespaces.has(node.object.name) || node.object.name === 'module'))
      && hasName(['exec', 'execSync', 'fork', 'register', 'registerHooks'], memberName(node))) {
      unresolvedExecutables.set(`unsupported-member:${node.start}:${node.end}`,
        { reason: 'unsupported-execution-capability', start: node.start, end: node.end });
    }
    if (node.type === 'Identifier' && unsupportedExecutionNames.has(node.name)) {
      const binding = parent?.type === 'ImportSpecifier' || parent?.type === 'VariableDeclarator' && parent.id === node
        || objectPatternBinding;
      if (!binding) unresolvedExecutables.set(`unsupported-name:${node.start}:${node.end}`,
        { reason: 'unsupported-execution-capability', start: node.start, end: node.end });
    }
    if (node.type === 'Identifier' && (workerNames.has(node.name) || node.name === 'Worker')) {
      const propertyKey = parent?.type === 'Property' && parent.key === node && parent.value !== node && !parent.computed
        || parent?.type === 'MemberExpression' && parent.property === node && !parent.computed;
      const binding = parent?.type === 'ImportSpecifier' || parent?.type === 'VariableDeclarator' && parent.id === node;
      const construction = workerNames.has(node.name) && parent?.type === 'NewExpression' && parent.callee === node;
      // This owned fixture wraps the public termination method and injects its
      // fault after the real worker exits. Constructor forwarding, entry changes
      // and other prototype access retain their normal execution rejection.
      const use = ancestors.at(-2), owner = ancestors.at(-3);
      const terminationPrototype = sourcePath === 'tests/images/jpeg-cancellation.test.ts' && workerNames.has(node.name)
        && parent?.type === 'MemberExpression' && parent.object === node && memberName(parent) === 'prototype';
      const terminationRead = terminationPrototype && use?.type === 'MemberExpression' && use.object === parent
        && memberName(use) === 'terminate' && owner?.type === 'VariableDeclarator' && owner.init === use;
      const terminationMock = terminationPrototype && use?.type === 'CallExpression' && use.arguments[0] === parent
        && use.arguments.length === 3 && staticString(use.arguments[1]) === 'terminate'
        && use.arguments[2]?.type === 'FunctionExpression' && use.arguments[2].async
        && use.callee?.type === 'MemberExpression' && memberName(use.callee) === 'method'
        && use.callee.object?.type === 'MemberExpression' && memberName(use.callee.object) === 'mock';
      if (!propertyKey && !binding && !construction && !terminationRead && !terminationMock) unresolvedExecutables.set(`worker:${node.start}:${node.end}`,
        { reason: 'unsupported-worker-entry', start: node.start, end: node.end });
    }
    if (node.type === 'Identifier' && requireNames.has(node.name)) {
      const allowed = parent?.type === 'CallExpression' && parent.callee === node
        || parent?.type === 'VariableDeclarator' && (parent.id === node || parent.init === node)
        || objectPatternBinding
        || parent?.type === 'Property' && parent.key === node && parent.value !== node && !parent.computed;
      if (!allowed) unresolvedCapability('require', node, 'forwarded-require-capability');
    }
    if (node.type === 'Identifier' && createRequireNames.has(node.name)) {
      const directCall = parent?.type === 'CallExpression' && parent.callee === node;
      const callConsumer = directCall ? ancestors.at(-2) : null;
      const consumedCreateRequire = directCall && (callConsumer?.type === 'VariableDeclarator' && callConsumer.init === parent
        || callConsumer?.type === 'CallExpression' && callConsumer.callee === parent
        || callConsumer?.type === 'MemberExpression' && callConsumer.object === parent && memberName(callConsumer) === 'resolve');
      const allowed = parent?.type === 'ImportSpecifier'
        || consumedCreateRequire
        || parent?.type === 'VariableDeclarator' && (parent.id === node || parent.init === node)
        || objectPatternBinding
        || parent?.type === 'Property' && parent.key === node && parent.value !== node && !parent.computed;
      if (!allowed) unresolvedCapability('require', node, 'forwarded-create-require-capability');
    }
    if (node.type === 'MemberExpression' && node.object?.type === 'Identifier' && node.object.name === 'module'
      && memberName(node) === 'require') {
      const allowed = parent?.type === 'CallExpression' && parent.callee === node
        || parent?.type === 'VariableDeclarator' && parent.init === node
        || parent?.type === 'MemberExpression' && parent.object === node && memberName(parent) === 'bind';
      if (!allowed) unresolvedCapability('require', node, 'forwarded-module-require-capability');
    }
    if (node.type === 'Identifier' && launchers.has(node.name)) {
      const allowed = parent?.type === 'ImportSpecifier'
        || parent?.type === 'VariableDeclarator' && (parent.id === node || parent.init === node)
        || objectPatternBinding
        || parent?.type === 'CallExpression' && parent.callee === node
        || parent?.type === 'Property' && parent.key === node && parent.value !== node && !parent.computed;
      if (!allowed) unresolvedExecutables.set(`capability:${node.start}:${node.end}`,
        { reason: 'forwarded-launcher-capability', start: node.start, end: node.end });
    }
    if (node.type === 'Identifier' && childProcessNamespaces.has(node.name)) {
      const allowed = parent?.type === 'ImportNamespaceSpecifier' || parent?.type === 'ImportDefaultSpecifier'
        || parent?.type === 'VariableDeclarator' && parent.id === node
        || parent?.type === 'MemberExpression' && parent.object === node
          && hasName(['spawn', 'spawnSync', 'execFile', 'execFileSync'], memberName(parent));
      if (!allowed) unresolvedExecutables.set(`namespace:${node.start}:${node.end}`,
        { reason: 'forwarded-child-process-namespace', start: node.start, end: node.end });
    }
  }
  const defaultExecutableTools = new Set(nodes.filter(({ node }) => node.type === 'AssignmentPattern'
    && node.left?.type === 'Identifier' && node.left.name === 'executable')
    .map(({ node }) => staticString(node.right)).filter(value => value));
  const parameterDefaults = new Map<string, SyntaxNode | null>();
  for (const { node } of nodes) {
    if (node.type !== 'AssignmentPattern' || node.left?.type !== 'Identifier') continue;
    if (parameterDefaults.has(node.left.name)) parameterDefaults.set(node.left.name, null);
    else parameterDefaults.set(node.left.name, node.right);
  }
  const resolveExecutable = (node: ChildNode, seen = new Set<string>()): { resolved: boolean; tools: string[] } => {
    if (node?.type === 'AwaitExpression') return resolveExecutable(node.argument, seen);
    if (node?.type === 'CallExpression' && node.callee?.type === 'Identifier' && realpathNames.has(node.callee.name)) {
      return resolveExecutable(node.arguments[0], seen);
    }
    // The reviewed media launcher receives the configured FFmpeg or ffprobe path.
    if (node && mediaExecutableArguments.has(node)) return { resolved: true, tools: ['ffmpeg', 'ffprobe'] };
    const literal = staticString(node);
    if (literal && /^[A-Za-z][A-Za-z0-9_.-]*$/u.test(literal)) {
      return { resolved: true, tools: [literal.replace(/\.exe$/iu, '').toLowerCase()] };
    }
    if (node?.type === 'MemberExpression' && node.object?.type === 'Identifier'
      && node.object.name === 'process' && memberName(node) === 'execPath') return { resolved: true, tools: [] };
    const variable = environmentMember(node);
    if (variable) { environmentVariables.add(variable); return { resolved: true, tools: [] }; }
    if (node?.type === 'Identifier' && environmentBindings.has(node.name)) return { resolved: true, tools: [] };
    if (node?.type === 'CallExpression' && node.callee?.type === 'Identifier'
      && validationExecutableNames.has(node.callee.name)) {
      const name = staticString(node.arguments[0]);
      return name ? { resolved: true, tools: [name.replace(/\.exe$/iu, '').toLowerCase()] } : { resolved: false, tools: [] };
    }
    if (node?.type === 'CallExpression' && node.callee?.type === 'MemberExpression'
      && node.callee.object?.type === 'Identifier' && node.callee.object.name === 'path'
      && memberName(node.callee) === 'resolve' && node.arguments.length) return resolveExecutable(node.arguments.at(-1), seen);
    if (node?.type === 'Identifier' && !seen.has(node.name)) {
      const declarations = declarationLists.get(node.name);
      if (declarations?.length === 1) {
        seen.add(node.name);
        return resolveExecutable(declarations[0].init, seen);
      }
      const fallback = parameterDefaults.get(node.name);
      if (fallback) {
        seen.add(node.name);
        return resolveExecutable(fallback, seen);
      }
    }
    if (node?.type === 'MemberExpression' && memberName(node) === 'executable') {
      if (node.object?.type === 'MemberExpression' && memberName(node.object) === 'remux') {
        return { resolved: true, tools: ['ffmpeg'] };
      }
      if (defaultExecutableTools.size === 1) return { resolved: true, tools: [...defaultExecutableTools].filter((tool): tool is string => tool !== null) };
    }
    return { resolved: false, tools: [] };
  };
  const constantExpression = (node: ChildNode, seen = new Set<string>()): ChildNode => {
    if (node?.type !== 'Identifier' || seen.has(node.name)) return node;
    const declarations = declarationLists.get(node.name);
    if (declarations?.length !== 1) return node;
    seen.add(node.name);
    return constantExpression(declarations[0].init, seen);
  };
  const staticScriptPath = (node: ChildNode, seen = new Set<SyntaxNode>()): string | null => {
    node = constantExpression(node);
    if (!node || seen.has(node)) return null;
    const nested = new Set(seen).add(node);
    if (node.type === 'AwaitExpression') return staticScriptPath(node.argument, nested);
    if (node?.type === 'Identifier' && node.name === 'repositoryRoot') return repositoryRoot;
    if (sourcePath && node.type === 'MemberExpression' && memberName(node) === 'url'
      && node.object?.type === 'MetaProperty' && node.object.meta?.name === 'import' && node.object.property?.name === 'meta') {
      return path.join(repositoryRoot, ...sourcePath.split('/'));
    }
    const literal = staticString(node);
    if (literal !== null) return literal;
    // The owned CLI canonicalizes its static repository directory before it
    // launches Node. resolveLocalImport still checks the actual canonical file.
    if (node?.type === 'CallExpression' && (node.callee?.type === 'Identifier' && ['fileURLToPath', 'realpath'].includes(node.callee.name)
      || node.callee?.type === 'MemberExpression' && hasName(['fileURLToPath', 'realpath'], memberName(node.callee)))) return staticScriptPath(node.arguments[0], nested);
    if (!shadowedUrl && node?.type === 'NewExpression' && node.callee?.name === 'URL' && node.arguments.length === 2) {
      const specifier = staticString(node.arguments[0]), base = node.arguments[1];
      if (sourcePath && specifier && base?.type === 'MemberExpression' && memberName(base) === 'url'
        && base.object?.type === 'MetaProperty' && base.object.meta?.name === 'import' && base.object.property?.name === 'meta') {
        return path.resolve(repositoryRoot, path.posix.dirname(sourcePath), specifier);
      }
    }
    if (node?.type === 'CallExpression' && node.callee?.type === 'MemberExpression'
      && node.callee.object?.name === 'path' && hasName(['join', 'resolve', 'dirname'], memberName(node.callee))) {
      const segments = node.arguments.map(argument => staticScriptPath(argument, nested));
      if (segments.length && segments.every(value => value !== null)) {
        if (memberName(node.callee) === 'dirname') return segments.length === 1 ? path.dirname(segments[0]) : null;
        return memberName(node.callee) === 'join' ? path.join(...segments) : path.resolve(repositoryRoot, ...segments);
      }
    }
    return null;
  };
  const nodeExecutionSource = (node: SyntaxNode<Extract<AnyNode, { type: 'CallExpression' }>>) => {
    const executable = constantExpression(node.arguments[0]);
    if (executable?.type !== 'MemberExpression' || !isProcessNamespace(executable.object) || memberName(executable) !== 'execPath') return;
    const args = constantExpression(node.arguments[1]);
    if (args?.type !== 'ArrayExpression') return;
    // A script argv entry executes the provider's main guard. Syntax checks,
    // eval source and ordinary later arguments do not execute that CLI entry.
    const first = staticString(constantExpression(args.elements[0]));
    const script = staticScriptPath(args.elements[first === '--' ? 1 : 0]);
    if (script === null) return;
    const options = constantExpression(node.arguments[2]);
    const cwd = options?.type === 'ObjectExpression' ? options.properties.find(property => propertyKeyName(property) === 'cwd') : null;
    const directory = cwd ? staticScriptPath(cwd.value) : repositoryRoot;
    if (directory === null && !path.isAbsolute(script)) return;
    const source = path.relative(repositoryRoot, path.resolve(repositoryRoot, directory ?? repositoryRoot, script)).replaceAll('\\', '/');
    if (!/^(?:src|tests|tools|plugins|packages)\/.*\.(?:js|mjs|cjs)$/u.test(source) && !isValidationTypeScriptSource(source)) return;
    executionSources.add(source);
    imports.set(`execution-source:${source}`, { kind: 'execution-source', specifier: path.join(repositoryRoot, ...source.split('/')) });
  };
  for (const { node, ancestors } of nodes) {
    if (node.type === 'NewExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'URL'
      && node.arguments.length === 2) {
      const specifier = staticSpecifier(node.arguments[0]), base = node.arguments[1];
      const importMetaBase = isModuleUrl(base);
      const directRead = ancestors.some(parent => parent.type === 'CallExpression'
        && hasName(['readFile', 'readFileSync', 'openSync'], parent.callee?.name ?? memberName(parent.callee)));
      const outputOrAssertion = !directRead && ancestors.some(parent => parent.type === 'CallExpression' && (
        hasName(['writeFile', 'writeFileSync', 'appendFile', 'appendFileSync'], parent.callee?.name ?? memberName(parent.callee))
        || parent.callee?.type === 'MemberExpression' && parent.callee.object?.type === 'Identifier' && parent.callee.object.name === 'assert'));
      if (!shadowedUrl && importMetaBase && specifier && /\.json(?:[?#]|$)/u.test(specifier)
        && !/^(?:[A-Za-z][A-Za-z0-9+.-]*:|[\\/])/u.test(specifier) && !/[\r\n\0]/u.test(specifier)
        // Existing declarations preserve environment remapping and distinguish
        // evidence identity assertions from actual external reads.
        && !/^(?:\.\.\/)*\.test-input\//u.test(specifier) && !outputOrAssertion) {
        fixtureSpecifiers.add(specifier);
      }
      if (specifier && /\.wasm$/u.test(specifier)) {
        if (!shadowedUrl && !/^(?:[A-Za-z][A-Za-z0-9+.-]*:|[\\/])/u.test(specifier)
          && base?.type === 'MemberExpression' && !base.computed
          && base.object?.type === 'MetaProperty' && base.object.meta?.name === 'import' && base.object.property?.name === 'meta'
          && base.property?.name === 'url') imports.set(`asset:${specifier}`, { kind: 'asset', specifier });
        else unresolvedCapability('wasm', node, 'unbound-wasm-asset-url');
      }
    }
    if (node.type === 'NewExpression' && node.callee?.type === 'Identifier' && workerNames.has(node.callee.name)) {
      const entry = node.arguments[0];
      const url = !shadowedUrl && entry?.type === 'NewExpression' && entry.callee?.type === 'Identifier' && entry.callee.name === 'URL';
      const self = url && entry.arguments.length === 1 && isModuleUrl(entry.arguments[0]);
      const specifier = url && entry.arguments.length === 2 && isModuleUrl(entry.arguments[1]) ? staticSpecifier(entry.arguments[0]) : null;
      const options = node.arguments[1];
      const safeOptions = !options || options.type === 'ObjectExpression' && options.properties.every(property =>
        property.type === 'Property' && property.kind === 'init' && !property.method && !property.computed && (
          hasName(['workerData', 'trackUnmanagedFds', 'name', 'resourceLimits', 'stdout', 'stderr'], propertyKeyName(property))
          || propertyKeyName(property) === 'execArgv' && property.value.type === 'ArrayExpression' && property.value.elements.length === 0));
      const script = specifier && /^\.{1,2}\//u.test(specifier) && (/\.(?:js|mjs|cjs)$/u.test(specifier) || sourcePath
        && isValidationTypeScriptSource(path.posix.join(path.posix.dirname(sourcePath), specifier)));
      if ((!self && !script) || !safeOptions || node.arguments.length > 2) unresolvedCapability('worker', node, 'unbound-worker-entry-or-options');
      else if (specifier) imports.set(`module:${specifier}`, { kind: 'module', specifier });
    }
    if (node.type === 'CallExpression' && node.callee?.type === 'Identifier'
      && validationExecutableNames.has(node.callee.name)) {
      const configured = staticString(node.arguments[0]);
      if (configured && toolReachable(node, ancestors)) tools.add(configured.replace(/\.exe$/iu, '').toLowerCase());
    }
    if (node.type === 'MemberExpression' && node.object?.type === 'Identifier'
      && moduleNamespaces.has(node.object.name) && node.computed && memberName(node) === null) {
      const value = { kind: 'require', reason: 'unresolved-module-capability', start: node.start, end: node.end };
      unresolved.set(`require:${node.start}:${node.end}`, value);
    }
    if (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      if (node.source) addSource(node.source, 'module', node);
    } else if (node.type === 'ImportExpression') {
      addSource(node.source, 'module', node);
    } else if (node.type === 'CallExpression' && (node.callee?.type === 'Identifier'
      && unsafeRequireNames.has(node.callee.name) || isCreateRequireCall(node.callee) && !importerCreateRequire(node.callee))) {
      const value = { kind: 'require', reason: 'unsupported-create-require-base', start: node.start, end: node.end };
      unresolved.set(`require:${node.start}:${node.end}`, value);
    } else if (node.type === 'CallExpression' && (node.callee?.type === 'Identifier' && requireNames.has(node.callee.name)
      || node.callee?.type === 'MemberExpression' && (memberName(node.callee) === 'require'
        || node.callee.object?.type === 'Identifier' && node.callee.object.name === 'module'
          && node.callee.computed && memberName(node.callee) === null)
      || isCreateRequireCall(node.callee))) {
      if (node.arguments.length === 1) addSource(node.arguments[0], 'require', node);
      else {
        const value = { kind: 'require', reason: 'non-static-specifier', start: node.start, end: node.end };
        unresolved.set(`require:${node.start}:${node.end}`, value);
      }
    }
    if (node.type === 'AssignmentPattern' && node.left?.type === 'Identifier' && node.left.name === 'executable') {
      const value = staticString(node.right);
      if (hasName(['ffmpeg', 'ffprobe', 'dotnet'], value) && toolReachable(node, ancestors)) tools.add(value);
    }
    const launcherCall = node.type === 'CallExpression' && (node.callee?.type === 'Identifier'
      && launchers.has(node.callee.name)
      || node.callee?.type === 'MemberExpression' && node.callee.object?.type === 'Identifier'
        && childProcessNamespaces.has(node.callee.object.name)
        && hasName(['spawn', 'spawnSync', 'execFile', 'execFileSync'], memberName(node.callee)));
    if (launcherCall && toolReachable(node, ancestors)) {
      const resolution = resolveExecutable(node.arguments[0]);
      nodeExecutionSource(node);
      for (const tool of resolution.tools) tools.add(tool);
      if (!resolution.resolved) unresolvedExecutables.set(`${node.start}:${node.end}`,
        { reason: 'non-static-executable', start: node.start, end: node.end });
    }
  }
  const registrations = testRegistrationCalls(nodes, syntax);
  const conditionalRegistration = registrations.some(({ ancestors }) => ancestors.some(ancestor =>
    ['IfStatement', 'ConditionalExpression', 'LogicalExpression', 'SwitchCase', 'WhileStatement', 'DoWhileStatement']
      .includes(ancestor.type)));
  const declaredServices = [];
  for (const { node } of nodes) if (node.type === 'VariableDeclarator' && node.id?.name === 'requiredValidationServices') {
    if (node.init?.type !== 'ArrayExpression' || node.init.elements.some(element =>
      !Object.hasOwn(dependencyVariables, staticString(element) ?? ''))) {
      throw new Error('requiredValidationServices must be a static array of known services.');
    }
    declaredServices.push(...node.init.elements.map(element => staticString(element)!));
  }
  const repositoryInspections = repositoryInspectionUses(nodes, syntax, sourcePath, requireNames);
  for (const provider of executionSources) if (repositoryInspectionEntrypoints.get(provider)?.has('main')
    && !repositoryInspections.some(value => value.provider === provider && value.entrypoint === 'main')) {
    repositoryInspections.push({ provider, entrypoint: 'main' });
  }
  return { declaredServices, importSpecifiers: [...imports.values()].sort((left, right) =>
    left.specifier.localeCompare(right.specifier) || left.kind.localeCompare(right.kind)),
  unresolvedImports: [...unresolved.values()], unresolvedExecutables: [...unresolvedExecutables.values()],
  tools: [...tools].sort(), environmentVariables: [...environmentVariables].sort(), testRegistrations: registrations.length,
  conditionalRegistration, referenceDeclarations: referenceDeclarations(source, nodes), literalFixtures: [...literalFixtures].sort(), fixtureSpecifiers: [...fixtureSpecifiers].sort(),
  executionSources: [...executionSources].sort(), repositoryInspections };
}

export async function inventory(environment = process.env) {
  const pending = [];
  const requestedMedia = Object.entries(originalMediaSwitches).filter(([, flag]) => environment[flag] === 'true');
  for (const directory of ['src', 'tests', 'tools','plugins','packages']) {
    for (const filename of await filesIn(path.join(repositoryRoot, directory))) {
      const relative = path.relative(repositoryRoot, filename).replaceAll('\\', '/');
      const script = /\.(?:js|mjs|cjs)$/u.test(filename) || isValidationTypeScriptSource(relative);
      if (!script && !filename.endsWith('.csproj')) continue;
      const bytes = await readFile(filename);
      const source = bytes.toString('utf8');
      const analysis: DependencyAnalysis = script
        ? analyzeJavaScriptDependencies(source, { sourcePath: relative }) : { importSpecifiers: [], unresolvedImports: [], unresolvedExecutables: [],
          tools: [], environmentVariables: [],
          testRegistrations: 0, conditionalRegistration: false, referenceDeclarations: [], fixtureSpecifiers: [] };
      // The host loads verified installed byte copies. Bind every bundled
      // package behind its reviewed load expressions to the candidate closure.
      if (relative === 'src/plugins/host.js' || relative === 'src/plugins/host.ts') {
        for(const entry of await readdir(path.join(repositoryRoot,'plugins'),{withFileTypes:true})){
          if(!entry.isDirectory())continue;
          const name=entry.name;
          const manifest=JSON.parse(await readFile(path.join(repositoryRoot,'plugins',name,'package.json'),'utf8'));
          analysis.importSpecifiers.push({kind:'module',specifier:`../../plugins/${name}/${manifest.mediamanager.entry}`},
            {kind:'module',specifier:`../../plugins/${name}/package.json`});
        }
        analysis.importSpecifiers.push({kind:'module',specifier:'../../packages/plugin-sdk/package.json'});
      }
      const variables = analysis.environmentVariables.filter(name => name.startsWith('MEDIAMANAGER_'));
      const declaredReferences = [];
      for (const declaration of analysis.referenceDeclarations) {
        if (declaration.dynamic) declaredReferences.push({ ...declaration, dynamic: true as const });
        else declaredReferences.push({ ...declaration, dynamic: false as const,
          ...await describeFile(validationPath(declaration.logicalPath, repositoryRoot, environment), { recursive: false }) });
      }
      const fixtureReferences = [];
      for (const value of new Set([...(analysis.literalFixtures ?? []), ...analysis.fixtureSpecifiers])) {
        fixtureReferences.push({ relativePath: value,
          ...await describeFile(analysis.fixtureSpecifiers.includes(value)
            ? fileURLToPath(new URL(value, pathToFileURL(filename))) : path.resolve(path.dirname(filename), value), { recursive: false }) });
      }
      const testFile = isTestFile(relative);
      pending.push({ path: relative,
        sha256: sha256(bytes), test: testFile, variables,
        services: [...new Set([...Object.entries(dependencyVariables).filter(([, variable]) => variables.includes(variable)).map(([name]) => name),
          ...requestedMedia.filter(([, flag]) => variables.includes(flag)).map(([name]) => name),
          ...(analysis.declaredServices ?? [])])].sort(),
        tools: analysis.tools,
        repositoryInspections: analysis.repositoryInspections ?? [],
        executionSources: analysis.executionSources ?? [],
        testRegistrations: analysis.testRegistrations,
        conditionalRegistration: testFile && (analysis.testRegistrations === 0 || analysis.conditionalRegistration),
        declaredReferences, fixtureReferences,
        importSpecifiers: analysis.importSpecifiers, unresolvedImports: analysis.unresolvedImports,
        unresolvedExecutables: analysis.unresolvedExecutables,
        filename });
    }
  }
  const rootRealPath = await realpath(repositoryRoot);
  const known = caseFoldedEntryMap(pending.map(entry => entry.path));
  const entries = [];
  for (const { filename, importSpecifiers, ...entry } of pending) {
    const imports = new Set<string>();
    const importedFiles = new Set<string>();
    const executionSources = new Set<string>();
    for (const dependency of importSpecifiers) {
      const resolved = await resolveLocalImport(filename, dependency, { rootRealPath, knownEntries: known });
      if (resolved.imported) {
        imports.add(resolved.imported);
        if (dependency.kind === 'execution-source') {
          executionSources.add(resolved.imported);
          if (repositoryInspectionEntrypoints.get(resolved.imported)?.has('main')
            && !entry.repositoryInspections.some(value => value.provider === resolved.imported && value.entrypoint === 'main')) {
            entry.repositoryInspections.push({ provider: resolved.imported, entrypoint: 'main' });
          }
        }
      }
      else if (resolved.importedFile) importedFiles.add(resolved.importedFile);
      else entry.unresolvedImports.push({ kind: dependency.kind, specifier: dependency.specifier, reason: resolved.error ?? 'unresolved-local-import' });
    }
    entries.push({ ...entry, imports: [...imports].sort(), executionSources: [...executionSources].sort(), importedFiles: [...importedFiles].sort() });
  }
  return { schemaVersion: 1, generatedAt: new Date().toISOString(),
    scope: 'AST-derived dependency inventory covers core, tests, tools, plugin packages and SDK exports. Two reviewed installed-package load expressions bind all bundled entries and manifests; generated third-party packages are bound by their test sources and host byte digests. Dynamic reads and hashes inside manifests still require execution.',
    entries, totals: { entries: entries.length, tests: entries.filter(entry => entry.test).length,
      externalReferenceConsumers: entries.filter(entry => entry.declaredReferences.length > 0).length,
      unavailableDeclaredReferences: entries.flatMap(entry => entry.declaredReferences).filter(entry => 'available' in entry && entry.available === false).length,
      conditionalRegistration: entries.filter(entry => entry.conditionalRegistration).length } };
}
