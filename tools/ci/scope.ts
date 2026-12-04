import { failureProperty } from '../../src/core/operation-failure.ts';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { dependencyClosure, isSyntaxNode, parseValidationModule, type ChildNode, type SyntaxNode } from '../validation/inventory.ts';
import { repositoryRoot, validationPath } from '../validation/paths.ts';
import { provisionedServicesFor, provisionedToolsFor } from './profile.ts';
export { ciExecutionArguments, ciProfile, ciTestConcurrency, provisionedServices, provisionedServicesFor,
  provisionedTools, provisionedToolsFor } from './profile.ts';

const unknown = Symbol('unknown');
const truthy = Symbol('truthy');
const falsy = Symbol('falsy');
interface LexicalScope {
  parent: LexicalScope | null;
  consts: Map<string, ChildNode>;
  shadowed: Set<string>;
  contextParams: Set<string>;
}
interface ScopedNode<Node extends SyntaxNode = SyntaxNode> { node: Node; scope: LexicalScope }

const exact = (value: unknown) => value !== unknown && value !== truthy && value !== falsy;
const truthiness = (value: unknown) => exact(value) ? Boolean(value) : value === unknown ? unknown : value === truthy;
const key = (node: ChildNode) => {
  if (node?.type !== 'MemberExpression') return undefined;
  const property = node.property;
  if (!node.computed && property.type === 'Identifier') return property.name;
  return node.computed && property.type === 'Literal' && typeof property.value === 'string' ? property.value : undefined;
};
const testRegistrationNames = new Set(['test', 'describe', 'it', 'suite']);
const testModifierNames = new Set(['skip', 'only', 'todo']);

function collectPatternNames(pattern: ChildNode, names: Set<string>) {
  if (!pattern) return;
  switch (pattern.type) {
    case 'Identifier': names.add(pattern.name); break;
    case 'AssignmentPattern': collectPatternNames(pattern.left, names); break;
    case 'RestElement': collectPatternNames(pattern.argument, names); break;
    case 'ArrayPattern': for (const element of pattern.elements) collectPatternNames(element, names); break;
    case 'ObjectPattern': for (const prop of pattern.properties) collectPatternNames(prop.type === 'RestElement' ? prop.argument : prop.value, names); break;
  }
}

function createScope(parent: LexicalScope | null = null): LexicalScope {
  return { parent, consts: new Map(), shadowed: new Set(), contextParams: new Set() };
}

function lookupConst(scope: LexicalScope, name: string) {
  for (let current: LexicalScope | null = scope; current; current = current.parent) {
    if (current.consts.has(name)) return { init: current.consts.get(name), scope: current };
    if (current.shadowed.has(name)) return null;
  }
  return null;
}

function isUnshadowed(scope: LexicalScope, name: string) {
  for (let current: LexicalScope | null = scope; current && current.parent; current = current.parent) {
    if (current.consts.has(name) || current.shadowed.has(name)) return false;
  }
  return true;
}

function isContextParam(scope: LexicalScope, name: string) {
  for (let current: LexicalScope | null = scope; current; current = current.parent) {
    if (current.contextParams.has(name)) return true;
    if (current.consts.has(name) || current.shadowed.has(name)) return false;
  }
  return false;
}

// Evaluate only side-effect-free syntax on real node:test registrations with
// lexical scope tracking. Unknown guards remain subject to the strict runner's
// zero-skip gate; test code is never imported to select scope.
export function skipGuards(source: string, environment: Record<string, unknown>, platform: string, sourcePath?: string) {
  const syntax = parseValidationModule(source, sourcePath);
  const testImports = new Set<string>();
  const namespaceImports = new Set<string>();
  for (const statement of syntax.body) {
    if (statement.type !== 'ImportDeclaration' || statement.source?.value !== 'node:test') continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type === 'ImportDefaultSpecifier') testImports.add(specifier.local.name);
      else if (specifier.type === 'ImportSpecifier' && testRegistrationNames.has('name' in specifier.imported ? specifier.imported.name : String(specifier.imported.value))) {
        testImports.add(specifier.local.name);
      } else if (specifier.type === 'ImportNamespaceSpecifier') namespaceImports.add(specifier.local.name);
    }
  }

  const guards: Array<{ expression: string; status: string }> = [];

  const classifyTestCallee = (callee: ChildNode, scope: LexicalScope): { mode: 'register' | 'skip' } | null => {
    if (!callee) return null;
    if (callee.type === 'Identifier') {
      if (testImports.has(callee.name) && isUnshadowed(scope, callee.name)) return { mode: 'register' };
      return null;
    }
    if (callee.type === 'MemberExpression' && !callee.computed && callee.property?.type === 'Identifier') {
      const prop = callee.property.name;
      if (callee.object?.type === 'Identifier') {
        const obj = callee.object.name;
        if (testImports.has(obj) && isUnshadowed(scope, obj) && testModifierNames.has(prop)) {
          return { mode: prop === 'skip' ? 'skip' : 'register' };
        }
        if (namespaceImports.has(obj) && isUnshadowed(scope, obj) && testRegistrationNames.has(prop)) {
          return { mode: 'register' };
        }
        if (isContextParam(scope, obj) && prop === 'test') {
          return { mode: 'register' };
        }
      } else if (callee.object?.type === 'MemberExpression' && testModifierNames.has(prop)) {
        const inner = classifyTestCallee(callee.object, scope);
        if (inner?.mode === 'register') return { mode: prop === 'skip' ? 'skip' : 'register' };
      }
    }
    return null;
  };

  const resolveObjectExpression = (node: ChildNode, scope: LexicalScope, seen = new Set<string>()): ScopedNode<Extract<SyntaxNode, { type: 'ObjectExpression' }>> | null => {
    if (!node) return null;
    if (node.type === 'ObjectExpression') return { node, scope };
    if (node.type === 'Identifier' && !seen.has(node.name)) {
      const binding = lookupConst(scope, node.name);
      if (binding?.init) return resolveObjectExpression(binding.init, binding.scope, new Set([...seen, node.name]));
    }
    return null;
  };

  const findSkipProperty = (objectExpr: Extract<SyntaxNode, { type: 'ObjectExpression' }>, scope: LexicalScope, seen = new Set<string>()): ScopedNode | null => {
    let found = null;
    for (const property of objectExpr.properties) {
      if (property.type === 'SpreadElement') {
        const spread = resolveObjectExpression(property.argument, scope, seen);
        if (spread) {
          const nested = findSkipProperty(spread.node, spread.scope, seen);
          if (nested) found = nested;
        }
      } else if (property.type === 'Property' && !property.computed && (property.key.name ?? property.key.value) === 'skip') {
        found = { node: property.value, scope };
      }
    }
    return found;
  };

  const evaluate = (node: ChildNode, scope: LexicalScope, seen = new Set<string>()): unknown => {
    if (!node) return unknown;
    if (node.type === 'Literal') return node.value;
    if (node.type === 'Identifier' && node.name === 'undefined' && isUnshadowed(scope, 'undefined')) return undefined;
    if (node.type === 'Identifier' && !seen.has(node.name)) {
      const binding = lookupConst(scope, node.name);
      if (binding?.init) return evaluate(binding.init, binding.scope, new Set([...seen, node.name]));
      return unknown;
    }
    if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'Boolean'
      && isUnshadowed(scope, 'Boolean') && node.arguments.length === 1) {
      return truthiness(evaluate(node.arguments[0], scope, seen));
    }
    if (node.type === 'MemberExpression' && node.object?.name === 'process' && key(node) === 'platform'
      && isUnshadowed(scope, 'process')) return platform;
    if (node.type === 'MemberExpression' && node.object?.type === 'MemberExpression'
      && node.object.object?.name === 'process' && key(node.object) === 'env' && isUnshadowed(scope, 'process')) {
      const name = key(node);
      if (typeof name === 'string') return environment[name];
    }
    if (node.type === 'UnaryExpression' && node.operator === '!') {
      const truth = truthiness(evaluate(node.argument, scope, seen));
      return truth === unknown ? unknown : !truth;
    }
    if (node.type === 'ConditionalExpression') {
      const testValue = truthiness(evaluate(node.test, scope, seen));
      if (testValue === unknown) return unknown;
      return evaluate(testValue ? node.consequent : node.alternate, scope, seen);
    }
    if (node.type === 'LogicalExpression') {
      if (node.operator !== '&&' && node.operator !== '||') return unknown;
      const winning = node.operator === '||';
      const left = evaluate(node.left, scope, seen), leftTruth = truthiness(left);
      if (leftTruth === winning) return left;
      const right = evaluate(node.right, scope, seen);
      if (leftTruth !== unknown) return right;
      if (truthiness(right) === winning) return winning ? truthy : falsy;
      return unknown;
    }
    if (node.type === 'BinaryExpression') {
      const left = evaluate(node.left, scope, seen), right = evaluate(node.right, scope, seen);
      if (!exact(left) || !exact(right)) return unknown;
      if (node.operator === '===') return left === right;
      if (node.operator === '!==') return left !== right;
    }
    return unknown;
  };

  const declareBlockBindings = (statements: readonly SyntaxNode[], scope: LexicalScope) => {
    for (const statement of statements) {
      if (!statement) continue;
      if (statement.type === 'VariableDeclaration') {
        for (const declaration of statement.declarations) {
          if (statement.kind === 'const' && declaration.id.type === 'Identifier') {
            scope.consts.set(declaration.id.name, declaration.init);
          } else {
            collectPatternNames(declaration.id, scope.shadowed);
          }
        }
      } else if (statement.type === 'FunctionDeclaration' && statement.id?.name) {
        scope.shadowed.add(statement.id.name);
      } else if (statement.type === 'ClassDeclaration' && statement.id?.name) {
        scope.shadowed.add(statement.id.name);
      }
    }
  };

  const visit = (value: unknown, scope: LexicalScope, testCallback = false) => {
    if (!isSyntaxNode(value)) return;
    const node = value;
    if (node.type === 'Program' || node.type === 'BlockStatement') {
      const next = node.type === 'Program' ? scope : createScope(scope);
      declareBlockBindings(node.body, next);
      for (const statement of node.body) visit(statement, next);
      return;
    }
    if (node.type === 'ForStatement' || node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
      const next = createScope(scope);
      const init = node.type === 'ForStatement' ? node.init : node.left;
      if (init?.type === 'VariableDeclaration') declareBlockBindings([init], next);
      for (const [prop, value] of Object.entries(node)) {
        if (prop === 'type' || prop === 'start' || prop === 'end') continue;
        if (Array.isArray(value)) value.forEach(child => visit(child, next));
        else if (value && typeof value === 'object') visit(value, next);
      }
      return;
    }
    if (node.type === 'CatchClause') {
      const next = createScope(scope);
      collectPatternNames(node.param, next.shadowed);
      visit(node.body, next);
      return;
    }
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      const next = createScope(scope);
      if (node.id?.name) next.shadowed.add(node.id.name);
      for (const param of node.params) collectPatternNames(param, next.shadowed);
      if (testCallback && node.params[0]?.type === 'Identifier') {
        next.contextParams.add(node.params[0].name);
      }
      if (node.body?.type === 'BlockStatement') {
        declareBlockBindings(node.body.body, next);
        for (const statement of node.body.body) visit(statement, next);
      } else {
        visit(node.body, next);
      }
      return;
    }
    if (node.type === 'CallExpression') {
      const registration = classifyTestCallee(node.callee, scope);
      if (registration) {
        if (registration.mode === 'skip') {
          guards.push({ expression: source.slice(node.callee.start, node.callee.end), status: 'skips' });
        } else {
          for (const argument of node.arguments) {
            const resolved = resolveObjectExpression(argument, scope);
            if (!resolved) continue;
            const skipProp = findSkipProperty(resolved.node, resolved.scope);
            if (skipProp) {
              const result = truthiness(evaluate(skipProp.node, skipProp.scope));
              guards.push({
                expression: source.slice(skipProp.node.start, skipProp.node.end),
                status: result === unknown ? 'runtime-check' : result ? 'skips' : 'runs',
              });
            }
            break;
          }
        }
        visit(node.callee, scope);
        for (let index = 0; index < node.arguments.length; index++) {
          const arg = node.arguments[index];
          const isCallback = index === node.arguments.length - 1
            && (arg?.type === 'FunctionExpression' || arg?.type === 'ArrowFunctionExpression');
          visit(arg, scope, isCallback);
        }
        return;
      }
    }
    for (const [prop, value] of Object.entries(node)) {
      if (prop === 'type' || prop === 'start' || prop === 'end') continue;
      if (Array.isArray(value)) value.forEach(child => visit(child, scope));
      else if (value && typeof value === 'object') visit(value, scope);
    }
  };

  visit(syntax, createScope());
  return guards;
}

export function repositoryRelative(filename: string) {
  const relative = path.relative(repositoryRoot, filename).replaceAll('\\', '/');
  return relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative) ? relative : null;
}

export function restrictToRequested(classification: { records: MutableSelection[] }, raw = '') {
  if (typeof raw !== 'string') throw new TypeError('Requested tests must be newline- or comma-separated text.');
  const requested = raw.split(/[\r\n,]+/u).map(value => value.trim()).filter(Boolean);
  if (!requested.length) return { requested, infrastructureErrors: [] };
  const discovered = new Set(classification.records.map((record) => record.path));
  const names = new Set<string>();
  // Validate the entire request before mutating the available-input selection.
  for (const filename of requested) {
    if (names.has(filename)) throw new Error(`Duplicate requested test: ${filename}`);
    if (!discovered.has(filename)) throw new Error(`Unknown requested test: ${filename}`);
    names.add(filename);
  }
  const infrastructureErrors: Array<{ code: string; filename: string; reasons: unknown }> = [];
  for (const record of classification.records) {
    if (!names.has(record.path)) {
      record.selected = false;
      if (!record.reasons.some((reason) => reason.code === 'not-requested')) record.reasons.push({ code: 'not-requested' });
    } else if (!record.selected) {
      infrastructureErrors.push({ code: 'requested-test-unavailable', filename: record.path, reasons: [...record.reasons] });
    }
  }
  return { requested, infrastructureErrors };
}

interface InputReference {
  logicalPath?: string; relativePath?: string; filename?: string; dynamic?: boolean;
  required?: boolean; available?: boolean;
}
interface ScopeEntry {
  path: string; test: boolean; imports?: readonly string[]; unresolvedImports?: readonly unknown[];
  services: readonly string[]; tools: readonly string[]; conditionalRegistration?: boolean;
  unresolvedExecutables?: readonly object[]; declaredReferences: readonly InputReference[]; fixtureReferences: readonly InputReference[];
}
interface MutableSelection { path: string; selected: boolean; reasons: ClassificationReason[] }

interface ClassificationReason {
  code: string;
  filename?: string;
  [detail: string]: unknown;
}
interface ClassifiedTest {
  path: string; selected: boolean; reasons: ClassificationReason[];
  dependencies: string[]; services: string[]; tools: string[];
  guards: Array<{ expression: string; status: string; consumer: string }>;
}

export async function classify({ dependencies, tracked, environment, platform = process.platform }: {
  dependencies: { entries: ScopeEntry[] }; tracked: ReadonlySet<string>; environment: NodeJS.ProcessEnv; platform?: NodeJS.Platform;
}) {
  const records: ClassifiedTest[] = [], closures = new Map<string, Set<string>>();
  const guards = new Map<string, Array<{ expression: string; status: string; }>>();
  const services = provisionedServicesFor(environment);
  const tools = provisionedToolsFor(platform);
  // Provisioning failures must fail execution, never make the selected scope smaller.
  const plannedEnvironment = { ...environment, MEDIAMANAGER_TEST_POSTGRES: environment.MEDIAMANAGER_TEST_POSTGRES || '<provisioned>',
    MEDIAMANAGER_DOTNET: environment.MEDIAMANAGER_DOTNET || '<provisioned>',
    ...(services.includes('alist') ? { MEDIAMANAGER_ALIST_EXECUTABLE: environment.MEDIAMANAGER_ALIST_EXECUTABLE || '<provisioned>' } : {}),
    ...(services.includes('nativeInstance') ? { MEDIAMANAGER_TEST_NATIVE_INSTANCE: environment.MEDIAMANAGER_TEST_NATIVE_INSTANCE || '<provisioned>',
      MEDIAMANAGER_NATIVE_INSTANCE_ROOT: environment.MEDIAMANAGER_NATIVE_INSTANCE_ROOT || '<provisioned>' } : {}),
    ...(services.includes('currentNativeSqlite') ? {
      MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE: environment.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE || '<provisioned>',
      MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE_MOUNT_CONTRACT_JSON: environment.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE_MOUNT_CONTRACT_JSON || '<provisioned>',
    } : {}),
    ...(services.includes('jellyfinWeb') ? { MEDIAMANAGER_JELLYFIN_WEB_ROOT: environment.MEDIAMANAGER_JELLYFIN_WEB_ROOT || '<provisioned>' } : {}),
    ...(services.includes('embyWeb') ? { MEDIAMANAGER_EMBY_WEB_ROOT: environment.MEDIAMANAGER_EMBY_WEB_ROOT || '<provisioned>' } : {}),
    ...(services.includes('browser') ? { MEDIAMANAGER_BROWSER_EXECUTABLE: environment.MEDIAMANAGER_BROWSER_EXECUTABLE || '<provisioned>' } : {}),
    ...(services.includes('jellyfinDll') ? { MEDIAMANAGER_JELLYFIN_DLL: environment.MEDIAMANAGER_JELLYFIN_DLL || '<provisioned>' } : {}) };
  const shipped = (filename: string) => {
    const relative = repositoryRelative(filename);
    return relative !== null && (tracked.has(relative) || [...tracked].some(file => file.startsWith(relative + '/')));
  };
  for (const test of dependencies.entries.filter((entry) => entry.test)) {
    const record: ClassifiedTest = { path: test.path, selected: true, reasons: [], dependencies: [], services: [], tools: [], guards: [] };
    let closure: ScopeEntry[];
    try { closure = dependencyClosure(dependencies, [test.path]); }
    catch (error) { record.reasons.push({ code: 'unresolved-import', detail: failureProperty(error, "message") }); closure = []; }
    closures.set(test.path, new Set(closure.map(entry => entry.path)));
    record.dependencies = closure.map(entry => entry.path);
    record.services = [...new Set(closure.flatMap(entry => entry.services))].sort();
    record.tools = [...new Set(closure.flatMap(entry => entry.tools))].sort();
    for (const entry of closure) {
      for (const name of entry.services.filter((name) => !services.includes(name))) {
        record.reasons.push({ code: 'service-not-provisioned', consumer: entry.path, service: name });
      }
      for (const name of entry.tools.filter((name) => !tools.includes(name))) {
        record.reasons.push({ code: 'tool-not-provisioned', consumer: entry.path, tool: name });
      }
      if (entry.conditionalRegistration) record.reasons.push({ code: 'conditional-registration', consumer: entry.path });
      for (const executable of entry.unresolvedExecutables || []) record.reasons.push({ code: 'unresolved-executable', consumer: entry.path, ...executable });
      for (const reference of [...entry.declaredReferences.filter((value) => value.required), ...entry.fixtureReferences]) {
        let filename = 'filename' in reference ? reference.filename : undefined;
        if ('dynamic' in reference && reference.dynamic) {
          const prefix = reference.logicalPath!.split(/\$\{|[?*]/u)[0];
          filename = validationPath(prefix.endsWith('/') ? prefix : path.dirname(prefix), repositoryRoot, environment);
        }
        if (!filename || !shipped(filename)) record.reasons.push({ code: 'input-not-shipped', consumer: entry.path,
          input: ('logicalPath' in reference ? reference.logicalPath : filename), filename });
        else if ('available' in reference && reference.available === false) record.reasons.push({ code: 'input-unavailable', consumer: entry.path, filename });
      }
      if (entry.test) {
        if (!guards.has(entry.path)) guards.set(entry.path, skipGuards(await readFile(path.join(repositoryRoot, entry.path), 'utf8'), plannedEnvironment, platform, entry.path));
        record.guards.push(...guards.get(entry.path)!.map((guard) => ({ consumer: entry.path, ...guard })));
      }
    }
    for (const guard of record.guards.filter(guard => guard.status === 'skips')) record.reasons.push({ code: 'declared-skip', ...guard });
    record.reasons = [...new Map(record.reasons.map(reason => [JSON.stringify(reason), reason] as const)).values()];
    record.selected = record.reasons.length === 0;
    records.push(record);
  }
  return { records, closures };
}

interface InputTree { name?: string; kind?: string; entries?: readonly InputTree[] }
interface ClassifiedInput extends InputTree {
  required?: boolean; requiredReasons?: readonly string[];
  filename: string; invalidExpectedDigest?: unknown; available: boolean; expectedDigestMatched?: boolean;
}

export function applyInputIdentity(classification: { records: MutableSelection[]; closures: ReadonlyMap<string, ReadonlySet<string>> },
  identity: { entries: readonly ClassifiedInput[] }, tracked: Pick<ReadonlySet<string>, 'has'>) {
  const infrastructureErrors: Array<{ code: string; filename: string; reasons: string[] }> = [];
  const sources = [...new Set([...classification.closures.values()].flatMap(closure => [...closure]))];
  for (const input of identity.entries.filter((entry) => entry.required)) {
    const requiredReasons = input.requiredReasons;
    if (!Array.isArray(requiredReasons) || !requiredReasons.length || new Set(requiredReasons).size !== requiredReasons.length
      || requiredReasons.some(reason => typeof reason !== 'string' || !reason.length)) {
      throw new TypeError(`Required input has invalid required-reason ownership: ${input.filename}`);
    }
    const supplied = requiredReasons.some(reason => /^(?:runtime|service|tool):/u.test(reason));
    const relative = repositoryRelative(input.filename);
    let code = input.invalidExpectedDigest ? 'input-digest-mismatch'
      // A hosted runner may happen to have a different executable at an old
      // recording's absolute path. That does not supply the recorded identity,
      // even if the incidental bytes match. Only declared current inputs are
      // held to the provisioning/digest failure gate below.
      : !supplied && relative === null ? 'input-not-shipped'
      : !input.available ? 'input-unavailable' : input.expectedDigestMatched === false ? 'input-digest-mismatch' : null;
    // A supplied input that fails its pinned digest is corrupt, not an absent
    // platform dependency. Preserve selection and fail the validation attempt.
    if (code === 'input-digest-mismatch') {
      infrastructureErrors.push({ code, filename: input.filename, reasons: requiredReasons }); continue;
    }
    if (!supplied && !code) {
      const inspect = (description: InputTree, prefix: string): boolean | undefined => description.kind === 'directory'
        ? description.entries?.every((child) => inspect(child, prefix + '/' + child.name))
        : tracked.has(prefix);
      if (relative === null || !inspect(input, relative)) code = 'input-not-shipped';
    }
    if (!code) continue;
    if (supplied) { infrastructureErrors.push({ code, filename: input.filename, reasons: requiredReasons }); continue; }
    const owners = sources.filter(source => requiredReasons.some(reason => reason.startsWith(source + ':')));
    let attributed = false;
    for (const record of classification.records) {
      if (!owners.some(source => classification.closures.get(record.path)?.has(source))) continue;
      record.reasons.push({ code, filename: input.filename, reasons: requiredReasons });
      record.selected = false; attributed = true;
    }
    if (!attributed && !classification.records.some((record) => record.reasons.some((reason) => reason.filename === input.filename))) {
      infrastructureErrors.push({ code: 'unattributed-input-failure', filename: input.filename, reasons: requiredReasons });
    }
  }
  return infrastructureErrors;
}
