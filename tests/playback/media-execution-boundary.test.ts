import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';
import { filesIn, walkSyntax, type SyntaxNode, type ChildNode } from '../../tools/validation/inventory.ts';

const sourceRoot = fileURLToPath(new URL('../../src/', import.meta.url));
const pluginRoot = fileURLToPath(new URL('../../plugins/', import.meta.url));
const sdkRoot = fileURLToPath(new URL('../../packages/plugin-sdk/', import.meta.url));
const productionRoots = [sourceRoot, pluginRoot, sdkRoot];
const sdkManifest: { exports: Record<string, string> } = JSON.parse(await readFile(path.join(sdkRoot, 'package.json'), 'utf8'));
const reviewedPluginImports = new Set([
  "import(pathToFileURL(path.join(directory,record.package.manifest.mediamanager.entry)).href+'?activation='+randomUUID())",
  'import(pathToFileURL(path.join(directory,next.package.manifest.mediamanager.entry)).href)',
  'import(pathToFileURL(path.join(directory,record.package.manifest.mediamanager.entry)).href)',
]);
const reviewedResourceImports = new Map([
  // Only the production entry point loads the two packaged database tools.
  ['main.js', new Set([
    "import(new URL('../tools/database/first-start.ts', import.meta.url).href)",
    "import(new URL('../tools/database/migration-service.ts', import.meta.url).href)",
  ])],
  // Kernel lease operations load the locked FFI only when acquiring on Darwin.
  ['migration/operation-lease.js', new Set(["import('koffi')"])],
  // The Windows host time-zone reader uses fixed system API bindings.
  ['http/local-time-zone.js', new Set(["import('koffi')"])],
  ['images/system-fonts/index.js', new Set(["import('koffi')", "import('./win32.js')", "import('./darwin.js')", "import('./linux.js')", "import('@napi-rs/canvas')"])],
  ['images/system-fonts/text.js', new Set(["import('./harfbuzz/index.mjs')"])],
  ['storage/archive-worker.js', new Set(["import('./resources/archive-codec.mjs')"])],
] satisfies [unknown, unknown][]);
const reviewedWorkerImports = new Map([
  // Thread identity controls native process.env lookup semantics only.
  ['production-target.js', ['isMainThread']],
  ['storage/archive-reader.js', ['Worker']],
  ['storage/archive-worker.js', ['parentPort', 'workerData']],
  // The Linux storage fallback runs atomic renames in a worker with a fixed entry point.
  ['storage/rename-exclusive.js', ['MessageChannel', 'Worker']],
  ['storage/linux-rename-worker.js', ['parentPort', 'workerData']],
  ['images/jpeg-codec/index.js', ['Worker']],
  ['images/jpeg-codec/worker.js', ['parentPort']],
  ['images/render-worker.js', ['Worker']],
  ['images/render-worker-entry.js', ['parentPort']],
] satisfies [unknown, unknown][]);
const reviewedWorkerConstructions = new Map([
  ['storage/archive-reader.js',
    "newWorker(newURL('./archive-worker.js',import.meta.url),{workerData,trackUnmanagedFds:true,resourceLimits:{maxOldGenerationSizeMb:256,maxYoungGenerationSizeMb:64,stackSizeMb:4}})"],
  ['storage/rename-exclusive.js',
    "newWorker(newURL('./linux-rename-worker.js',import.meta.url),{workerData:{number,currentDirectory,renameNoReplace}})"],
  ['images/jpeg-codec/index.js', "newWorker(newURL('./worker.js',import.meta.url),{trackUnmanagedFds:true})"],
  ['images/render-worker.js', "newWorker(newURL('./render-worker-entry.js',import.meta.url))"],
] satisfies [unknown, unknown][]);
const reviewedResourceReflection = new Map([
  ['plugins/host.js', new Set(['Object.getPrototypeOf(value)', 'Reflect.get(target,key,target)', 'Reflect.getOwnPropertyDescriptor(value,key)'])],
  ['../plugins/local/adapter.js', new Set(['Reflect.get(object,key,object)'])],
  ['images/service.js', new Set(['Object.getOwnPropertyDescriptors(current)'])],
  // Scratch rows use plain objects and SQLite's null-prototype records for JSON storage.
  ['migration/emby/catalog-store.js', new Set([
    'Object.getPrototypeOf(value)!==Object.prototype',
    'Object.getPrototypeOf(value)!==null',
  ])],
  ['database/postgres.js', new Set([
    "Object.getOwnPropertyDescriptor(query,'text')",
    "Object.getOwnPropertyDescriptor(query,'values')",
    'Object.getPrototypeOf(query)!==Object.prototype',
  ])],
] satisfies [unknown, unknown][]);
const allowedChildProcessModules = ['media-execution/process.js'];
// Vendored font, JPEG and archive WASM resource loaders use Emscripten module/FS
// bridges. They do not execute external media tools; keep their bytes exact.
const reviewedGeneratedResources = new Map([
  ['images/system-fonts/harfbuzz/harfbuzz.js', '074ea18bd5f22e1e1aa7ad000f79a271b935390da9e5be94cc91b5aa55901c78'],
  ['images/system-fonts/harfbuzz/index.mjs', '04ece1914c8720ad96257728119c1bf24088ee4ef3ab2a2ca688c9a4895d4e7e'],
  ['storage/resources/archive-codec.mjs', 'ed4e0fd0d4e40c46c0fc2581b41cce7f169a21eff4312e68daf10840f8d600c8'],
  ['images/jpeg-codec/jpeg-codec.mjs', 'e50bcf26bb5487b85a9b740e87ee43b697883cd1827ce60edcf2a5b936a8bb83'],
] satisfies [unknown, unknown][]);

const alternateModules = new Set(['worker_threads', 'cluster', 'vm', 'module', 'process', 'inspector', 'repl']);
const indirectProperties = new Set([
  'binding', '_linkedBinding', 'dlopen', 'execve', 'getBuiltinModule', 'mainModule', 'spawn', 'spawnSync',
  'execSync', 'execFile', 'execFileSync',
  'fork', 'require', 'createRequire', 'Bun', 'Deno', 'Worker', 'WebAssembly', 'eval', 'Function', '__proto__',
  'prototype', 'caller', 'callee',
]);
const hasIndirectProperty = (value: unknown) => typeof value === 'string' && indirectProperties.has(value);
const indirectIdentifiers = new Set(['Bun', 'Deno', 'Worker', 'WebAssembly', 'createRequire', 'eval', 'Function']);
const reflectiveProperties = new Set([
  'getOwnPropertyDescriptor', 'getOwnPropertyDescriptors', 'getPrototypeOf', 'setPrototypeOf',
  'construct', 'apply', 'get', 'set',
]);

function staticText(node: ChildNode): string | null {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
  }
  if (node?.type === 'BinaryExpression' && node.operator === '+') {
    const left = staticText(node.left); const right = staticText(node.right);
    return left === null || right === null ? null : left + right;
  }
  return null;
}

function propertyName(node: ChildNode): string | null {
  if (node?.type !== 'MemberExpression') return null;
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  return staticText(node.property);
}

function within(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function bindingIdentifier(node: SyntaxNode, parent: ChildNode) {
  return parent?.type === 'VariableDeclarator' && parent.id === node
    || /^(?:Function|ArrowFunction)/u.test(parent?.type || '') && parent?.params?.some(param => param === node)
    || parent?.type === 'Property' && parent.key === node && parent.value !== node && !parent.computed
    || parent?.type === 'MethodDefinition' && parent.key === node && !parent.computed
    || parent?.type === 'PropertyDefinition' && parent.key === node && !parent.computed
    || parent?.type === 'MemberExpression' && parent.property === node && !parent.computed
    || parent?.type === 'ImportSpecifier' || parent?.type === 'ImportDefaultSpecifier'
    || parent?.type === 'ImportNamespaceSpecifier';
}

export function auditMediaExecutionSource(relative: string, source: string) {
  const syntax = parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
  const expression = (node: { start?: number | undefined; end?: number | undefined }) => source.slice(node.start, node.end).replace(/\s+/gu, '');
  const reviewedReflection = reviewedResourceReflection.get(relative);
  const reviewedPrototypeCheck = (node: ChildNode) => node?.type === 'BinaryExpression'
    && reviewedReflection?.has(expression(node)) === true;
  const bindsSymbol = (pattern: ChildNode): boolean => pattern?.type === 'Identifier' ? pattern.name === 'Symbol'
    : pattern?.type === 'AssignmentPattern' ? bindsSymbol(pattern.left)
      : pattern?.type === 'RestElement' ? bindsSymbol(pattern.argument)
        : pattern?.type === 'ArrayPattern' ? pattern.elements.some(bindsSymbol)
          : pattern?.type === 'ObjectPattern' && pattern.properties.some((property) => bindsSymbol(
            property.type === 'RestElement' ? property.argument : property.value));
  let symbolShadowed = false;
  walkSyntax(syntax, (node) => {
    if (node.type === 'VariableDeclarator' && bindsSymbol(node.id)
      || /^(?:Function|ArrowFunction)/u.test(node.type) && (bindsSymbol(node.id) || node.params?.some(bindsSymbol))
      || /^Class/u.test(node.type) && bindsSymbol(node.id)
      || node.type === 'CatchClause' && bindsSymbol(node.param)
      || /^Import.*Specifier$/u.test(node.type) && node.local?.name === 'Symbol'
      || node.type === 'AssignmentExpression' && bindsSymbol(node.left)
      || node.type === 'UpdateExpression' && bindsSymbol(node.argument)) symbolShadowed = true;
  });
  const symbolRegistryKey = (key: ChildNode) => !symbolShadowed && key?.type === 'CallExpression'
    && key.callee?.type === 'MemberExpression' && key.callee.object?.type === 'Identifier'
    && key.callee.object.name === 'Symbol' && propertyName(key.callee) === 'for'
    && key.arguments.length === 1 && typeof staticText(key.arguments[0]) === 'string';
  walkSyntax(syntax, (node) => {
    if (node.type !== 'ImportExpression') return;
    const specifier = relative === 'main.js' ? source.slice(node.start, node.end) : expression(node);
    assert.equal(relative === 'plugins/host.js' && reviewedPluginImports.has(specifier)
      || reviewedResourceImports.get(relative)?.has(specifier) === true, true,
    `${relative} must not use dynamic import outside the reviewed entry points`);
  });
  const childProcessImports: Array<Extract<SyntaxNode, { type: 'ImportDeclaration' | 'ExportAllDeclaration' | 'ExportNamedDeclaration' }>> = [];
  let spawnCalls = 0;
  walkSyntax(syntax, (node, parent, ancestors) => {
    if (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      if (!node.source) return;
      const moduleName = String(node.source.value).replace(/^node:/u, '');
      if (moduleName === 'child_process') childProcessImports.push(node);
      if (alternateModules.has(moduleName)) {
        const allowed = reviewedWorkerImports.get(relative);
        assert.equal(moduleName === 'worker_threads' && node.type === 'ImportDeclaration' && Boolean(allowed)
          && node.specifiers.every(specifier => specifier.type === 'ImportSpecifier'
            && specifier.imported.type === 'Identifier' && allowed!.includes(specifier.imported.name) && specifier.local.name === specifier.imported.name), true,
        `${relative} must not load an alternate execution runtime`);
      }
      if (/^(?:data|file|https?):/u.test(String(node.source.value))
        || /\.(?:node|wasm)(?:[?#]|$)/u.test(String(node.source.value))) {
        assert.fail(`${relative} must not use an indirect execution bridge`);
      }
      const specifier = String(node.source.value).replace(/[?#].*$/u, '');
      if (specifier.startsWith('@mediamanager/plugin-sdk/')) {
        const entry = sdkManifest.exports['./' + specifier.slice('@mediamanager/plugin-sdk/'.length)];
        assert.equal(typeof entry, 'string', `${relative} must use a declared plugin SDK export`);
        assert.equal(within(sdkRoot, path.resolve(sdkRoot, entry)), true, `${relative} must not escape the plugin SDK`);
      }
      if (/^(?:\.{1,2}[\\/]|[\\/]|[A-Za-z]:[\\/])/u.test(specifier)) {
        const target = path.resolve(sourceRoot, path.dirname(relative), specifier);
        assert.equal(productionRoots.some(root => within(root, target)), true,
          `${relative} must not import production code from outside src, plugins, or the SDK`);
      }
    }
    if (node.type === 'CallExpression') {
      if (node.callee.type === 'Identifier' && node.callee.name === 'require') {
        assert.fail(`${relative} must not use an indirect execution bridge`);
      }
      if (node.callee.type === 'Identifier' && ['exec', 'execSync', 'execFile', 'execFileSync', 'fork'].includes(node.callee.name)) {
        assert.fail(`${relative} must use the reviewed argument-array spawn boundary`);
      }
      if (node.callee.type === 'MemberExpression' && node.callee.object?.type === 'Identifier'
        && ['Object', 'Reflect'].includes(node.callee.object.name)
        && reflectiveProperties.has(propertyName(node.callee) ?? '')) {
        assert.ok(reviewedReflection?.has(expression(node)) || reviewedPrototypeCheck(parent),
          `${relative} must not use an indirect execution bridge`);
      }
      if (node.callee.type === 'Identifier' && node.callee.name === 'spawn') {
        assert.ok(allowedChildProcessModules.includes(relative), `${relative} must not load child_process`);
        spawnCalls++;
        const options = node.arguments.at(-1);
        assert.equal(options?.type, 'ObjectExpression',
          `${relative} must explicitly disable the command shell for every spawn call`);
        assert.equal(options.properties.some((property) => property.type === 'SpreadElement'), false,
          `${relative} must not spread unknown command shell options`);
        const shell = options.properties.filter((property) => property.type === 'Property'
          && (!property.computed && property.key.type === 'Identifier' && property.key.name === 'shell'
            || property.computed && staticText(property.key) === 'shell'));
        assert.equal(shell.length, 1, `${relative} must declare exactly one command shell option`);
        assert.equal(shell[0].kind === 'init' && shell[0].value?.type === 'Literal' && shell[0].value.value === false, true,
          `${relative} must explicitly disable the command shell for every spawn call`);
      }
    }
    if (node.type === 'MemberExpression') {
      const property = propertyName(node);
      if (property === 'constructor') {
        const readsFunctionKind = parent?.type === 'MemberExpression' && parent.object === node
          && propertyName(parent) === 'name';
        assert.equal(readsFunctionKind, true,
          `${relative} must not use a dynamic Function constructor as an indirect execution bridge`);
      }
      // The host freezes the methods on handles exposed to metadata providers.
      // Only the standalone top-level statement may use this prototype.
      const frozenHandle = relative === 'library/postgres-linked-children.js' && property === 'prototype'
        && ancestors.length === 3 && ancestors[1].type === 'ExpressionStatement' && parent?.type === 'CallExpression'
        && expression(parent) === 'Object.freeze(LinkedChildrenHandle.prototype)';
      if (property !== null && indirectProperties.has(property) && !(property === 'prototype' && (reviewedPrototypeCheck(parent) || frozenHandle))) {
        assert.fail(`${relative} must not use an indirect execution bridge`);
      }
      if (node.object?.type === 'Identifier' && node.object.name === 'process' && node.computed && property === null) {
        assert.fail(`${relative} must not use an indirect execution bridge`);
      }
      if (node.object?.type === 'Identifier' && node.object.name === 'globalThis' && property === 'process') {
        assert.fail(`${relative} must not use an indirect execution bridge`);
      }
      if (node.object?.type === 'Identifier' && node.object.name === 'globalThis'
        && property !== 'fetch' && !(node.computed && symbolRegistryKey(node.property))) {
        assert.fail(`${relative} must not use an indirect execution bridge`);
      }
      if (node.object?.type === 'Identifier' && node.object.name === 'global') {
        assert.fail(`${relative} must not use an indirect execution bridge`);
      }
    }
    if (node.type === 'Property' && parent?.type === 'ObjectPattern'
      && (hasIndirectProperty(node.computed ? staticText(node.key) : node.key?.name || node.key?.value)
        || (node.computed ? staticText(node.key) : node.key?.name || node.key?.value) === 'constructor')) {
      assert.fail(`${relative} must not destructure an indirect execution bridge`);
    }
    const reviewedWorkerIdentifier = node.type === 'Identifier' && node.name === 'Worker' && reviewedWorkerConstructions.has(relative)
      && (parent?.type === 'ImportSpecifier' || parent?.type === 'NewExpression' && parent.callee === node
        && expression(parent) === reviewedWorkerConstructions.get(relative));
    if (node.type === 'Identifier' && indirectIdentifiers.has(node.name) && !reviewedWorkerIdentifier) {
      assert.fail(`${relative} must not use an indirect execution bridge`);
    }
    if (node.type === 'Identifier' && node.name === 'spawn'
      && !(parent?.type === 'ImportSpecifier' && parent.local === node)
      && !(parent?.type === 'ImportSpecifier' && parent.imported === node)
      && !(parent?.type === 'CallExpression' && parent.callee === node)) {
      assert.fail(`${relative} may not alias or forward the spawn capability`);
    }
    if (node.type === 'Identifier' && ['process', 'globalThis', 'global'].includes(node.name) && !bindingIdentifier(node, parent)
      && !(parent?.type === 'MemberExpression' && parent.object === node)) {
      assert.fail(`${relative} must not alias or forward an indirect execution bridge`);
    }
  });
  if (!allowedChildProcessModules.includes(relative)) {
    assert.equal(childProcessImports.length, 0, `${relative} must not load child_process`);
    return false;
  }
  assert.equal(childProcessImports.length, 1, `${relative} must use one static named child_process import`);
  assert.equal(childProcessImports[0].type, 'ImportDeclaration', `${relative} must import child_process directly`);
  assert.equal(childProcessImports[0].specifiers.length, 1, `${relative} may import only the unaliased spawn function`);
  const imported = childProcessImports[0].specifiers[0];
  assert.equal(imported.type === 'ImportSpecifier' && imported.imported.name === 'spawn' && imported.local.name === 'spawn', true,
    `${relative} may import only the unaliased spawn function`);
  assert.ok(spawnCalls > 0, `${relative} must actually use its spawn import`);
  return true;
}

async function sourceFiles(directory: string) {
  return (await filesIn(directory)).filter(filename => /\.(?:c|m)?js$/u.test(filename));
}

test('production process execution stays inside the local media execution module', async () => {
  const processModules: Array<string> = [];
  for (const filename of (await Promise.all(productionRoots.map(sourceFiles))).flat()) {
    const relative = path.relative(sourceRoot, filename).replaceAll('\\', '/');
    const source = await readFile(filename, 'utf8');
    if (reviewedGeneratedResources.has(relative)) {
      assert.equal(createHash('sha256').update(await readFile(filename)).digest('hex'), reviewedGeneratedResources.get(relative));
      continue;
    }
    if (auditMediaExecutionSource(relative, source)) processModules.push(relative);
  }
  assert.deepEqual(processModules.sort(), allowedChildProcessModules);
});

test('plugin entry and resource exceptions remain limited to their reviewed expressions', () => {
  const links = 'library/postgres-linked-children.js';
  const freeze = 'Object.freeze(LinkedChildrenHandle.prototype)';
  assert.equal(auditMediaExecutionSource(links, freeze + ';'), false);
  assert.throws(() => auditMediaExecutionSource('library/query.js', freeze + ';'), /indirect execution bridge/u);
  for (const source of ['LinkedChildrenHandle.prototype;', 'Object.freeze(Other.prototype);',
    'const published = ' + freeze + ';', 'function shadow(Object) { ' + freeze + '; }', freeze + '; LinkedChildrenHandle.prototype;']) {
    assert.throws(() => auditMediaExecutionSource(links, source), /indirect execution bridge/u);
  }
  assert.throws(() => auditMediaExecutionSource('migration/emby/catalog-store.js', 'const prototype = Object.getPrototypeOf(value);'),
    /indirect execution bridge/u);
  assert.equal(auditMediaExecutionSource('../plugins/xmltv/provider.js',
    "const owners = globalThis[Symbol.for('ordinary-owned-metadata')] ??= new Set();"), false);
  for (const source of ["const Symbol = { for: () => 'process' }; globalThis[Symbol.for('metadata')];",
    "function metadata(Symbol) { return globalThis[Symbol.for('metadata')]; }",
    "const { Symbol } = other; globalThis[Symbol.for('metadata')];"]) {
    assert.throws(() => auditMediaExecutionSource('../plugins/xmltv/provider.js', source), /indirect execution bridge/u);
  }
  assert.equal(auditMediaExecutionSource('production-target.js', "import { isMainThread } from 'node:worker_threads';"), false);
  assert.throws(() => auditMediaExecutionSource('production-target.js', "import { Worker } from 'node:worker_threads';"), /alternate execution runtime/u);
  const workerImport = "import { Worker } from 'node:worker_threads';";
  for (const [relative, construction] of reviewedWorkerConstructions) {
    assert.equal(auditMediaExecutionSource(relative, workerImport + construction.replace('newWorker', 'new Worker').replace('newURL', 'new URL')), false);
    assert.throws(() => auditMediaExecutionSource(relative, workerImport + 'new Worker(entry);'), /indirect execution bridge/u);
    assert.throws(() => auditMediaExecutionSource(relative, workerImport + 'const other = Worker;'), /indirect execution bridge/u);
    assert.throws(() => auditMediaExecutionSource(relative, workerImport + 'new Worker(new URL("./unreviewed.js", import.meta.url));'), /indirect execution bridge/u);
  }
  for (const relative of reviewedResourceImports.keys()) {
    assert.throws(() => auditMediaExecutionSource(relative, "await import('node:child_process');"), /dynamic import/u);
    assert.throws(() => auditMediaExecutionSource(relative, 'await import(entry);'), /dynamic import/u);
  }
  for (const file of ['first-start', 'migration-service']) {
    const startup = `await import(new URL('../tools/database/${file}.ts', import.meta.url).href);`;
    assert.equal(auditMediaExecutionSource('main.js', startup), false);
    assert.throws(() => auditMediaExecutionSource('library/query.js', startup), /dynamic import/u);
    assert.throws(() => auditMediaExecutionSource('main.js', startup.replace(file, 'other')), /dynamic import/u);
    assert.throws(() => auditMediaExecutionSource('main.js', startup.replace('import.meta.url', 'base')), /dynamic import/u);
    assert.throws(() => auditMediaExecutionSource('main.js', startup.replace('new URL', 'newURL')), /dynamic import/u);
  }
  assert.equal(auditMediaExecutionSource('migration/operation-lease.js', "await import('koffi');"), false);
  assert.equal(auditMediaExecutionSource('http/local-time-zone.js', "const api = process.platform === 'win32' ? (await import('koffi')).default : undefined;"), false);
  assert.throws(() => auditMediaExecutionSource('http/local-time-zone.js',
    "import { createRequire } from 'node:module'; createRequire(import.meta.url)('koffi');"), /alternate execution runtime/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js', "await import('koffi');"), /dynamic import/u);
  for (const expression of reviewedPluginImports) {
    assert.equal(auditMediaExecutionSource('plugins/host.js', expression + ';'), false);
    assert.throws(() => auditMediaExecutionSource('../plugins/local/adapter.js', expression + ';'), /dynamic import/u);
  }
  for (const source of ["await import('node:child_process');", 'await import(entry);',
    "Reflect.get(process, 'getBuiltinModule')('node:child_process');", 'Object.getPrototypeOf(process);',
    'Object.getOwnPropertyDescriptors(capabilities);']) {
    assert.throws(() => auditMediaExecutionSource('plugins/host.js', source), /dynamic import|indirect execution bridge/u);
  }
  for (const source of ["Object.getOwnPropertyDescriptor(query, 'text')?.value;",
    "Object.getOwnPropertyDescriptor(query, 'values')?.value;", 'Object.getPrototypeOf(query) !== Object.prototype;']) {
    assert.equal(auditMediaExecutionSource('database/postgres.js', source), false);
    assert.throws(() => auditMediaExecutionSource('library/query.js', source), /indirect execution bridge/u);
  }
  for (const source of ["Object.getOwnPropertyDescriptor(query, 'constructor');",
    'Object.getPrototypeOf(query);', 'Object.prototype;', 'Object.getPrototypeOf(process) !== Object.prototype;']) {
    assert.throws(() => auditMediaExecutionSource('database/postgres.js', source), /indirect execution bridge/u);
  }
  assert.throws(() => auditMediaExecutionSource('../plugins/local/adapter.js',
    "import { spawn } from 'node:child_process'; spawn('ffmpeg', [], { shell: false });"), /must not load child_process/u);
  assert.throws(() => auditMediaExecutionSource('../packages/plugin-sdk/bridge.js',
    "import '../../tools/check.ts';"), /outside src/u);
  assert.throws(() => auditMediaExecutionSource('../plugins/local/adapter.js',
    "import '@mediamanager/plugin-sdk/undeclared';"), /declared plugin SDK export/u);
});

test('media execution guard rejects alias, dynamic bridge, shell, and unreviewed-module bypasses', () => {
  assert.equal(auditMediaExecutionSource('media-execution/process.js',
    "import { spawn } from 'node:child_process'; spawn('ffprobe', [], { shell: false });"), true);
  assert.throws(() => auditMediaExecutionSource('media-execution/process.js',
    "import { exec as launch } from 'node:child_process'; launch('ffmpeg');"), /unaliased spawn/u);
  assert.throws(() => auditMediaExecutionSource('media-execution/process.js',
    "const launch = process.getBuiltinModule('node:' + 'child_process').spawn; launch('ffmpeg');"),
  /indirect execution bridge/u);
  assert.throws(() => auditMediaExecutionSource('media-execution/process.js',
    "import { spawn } from 'node:child_process'; spawn('ffmpeg', [], { shell: true });"), /command shell/u);
  assert.throws(() => auditMediaExecutionSource('media-execution/process.js',
    "import { spawn } from 'node:child_process'; spawn('ffmpeg', [], { shell: false, shell: true });"),
  /exactly one command shell/u);
  assert.throws(() => auditMediaExecutionSource('media-execution/process.js',
    "import { spawn } from 'node:child_process'; spawn('ffmpeg', [], { shell: false, ...{ shell: true } });"),
  /spread unknown command shell/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js',
    "import { spawn } from 'node:child_process'; spawn('ffmpeg', [], { shell: false });"), /must not load child_process/u);
  for (const source of [
    "const { spawn } = await import('node:' + 'child_' + 'process'); spawn('ffmpeg', [], { shell: false });",
    "const { spawn } = await import(`node:${'child_process'}`); spawn('ffmpeg', [], { shell: false });",
    "const bridge = 'child_process'; const { spawn } = await import(bridge); spawn('ffmpeg', [], { shell: false });",
    "const load = specifier => import(specifier); const { Worker } = await load('node:worker_threads'); new Worker('worker.js');",
    "const { spawn } = await import /* split token from call */ ('node:child_process'); spawn('ffmpeg', [], { shell: false });",
  ]) {
    assert.throws(() => auditMediaExecutionSource('library/query.js', source), /dynamic import/u);
  }
  assert.throws(() => auditMediaExecutionSource('library/query.js',
    "import * as runtime from 'node:module'; const load = runtime['create' + 'Require'](import.meta.url); load('child_process');"),
  /alternate execution runtime/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js',
    "const key = 'getBuiltinModule'; process[key]('node:child_process').spawn('ffmpeg');"),
  /indirect execution bridge/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js',
    "const host = process; const bridge = 'node:child_' + 'process'; host.getBuiltinModule(bridge).spawn('ffmpeg', [], { shell: true });"),
  /indirect execution bridge/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js',
    "const host = process; const method = 'get' + 'BuiltinModule'; host[method]('node:child_process').spawn('ffmpeg');"),
  /indirect execution bridge/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js',
    "process.dlopen(module, './payload.node');"), /indirect execution bridge/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js',
    "process.execve('calc', [], process.env);"), /indirect execution bridge/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js',
    "(()=>{}).constructor(\"process.getBuiltinModule('node:child_process').execFile('calc')\")();"),
  /indirect execution bridge/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js',
    "const { constructor: build }=(()=>{}); build(\"process.getBuiltinModule('node:child_process').execFile('calc')\")();"),
  /indirect execution bridge/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js',
    "const build=Object.getOwnPropertyDescriptor(()=>{},'constructor').value; build('return process')();"),
  /indirect execution bridge/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js',
    "const load=Object.getOwnPropertyDescriptor(process,'getBuiltinModule').value; load('node:child_process').execFile('calc');"),
  /indirect execution bridge/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js',
    "const suffix=()=> 'cess', method=()=> 'getBuiltinModule', action=()=> 'execFile'; globalThis['pro'+suffix()][method()]('node:child_process')[action()]('calc');"),
  /indirect execution bridge/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js',
    "const k='getBuiltinModule', action='execFile'; global.process[k]('node:child_process')[action]('calc');"),
  /indirect execution bridge/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js',
    "const g=global, k=()=> 'getBuiltinModule', action=()=> 'execFile'; g.process[k()]('node:child_process')[action()]('calc');"),
  /indirect execution bridge/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js',
    "import proc from 'node:process'; proc[()=> 'getBuiltinModule']('node:child_process');"),
  /alternate execution runtime/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js',
    "import inspector from 'node:inspector'; new inspector.Session();"), /alternate execution runtime/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js',
    "import repl from 'node:repl'; repl.start().eval('process.exit()');"), /alternate execution runtime/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js',
    "function seed(){ const method='cwd'; const launch='pid'; } function run(method, launch){ process[method]('node:child_process')[launch]('calc'); } run('getBuiltinModule','execFile');"),
  /indirect execution bridge/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js', "import '../../tools/check.ts';"),
    /outside src/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js', "import '../../tests/compat/native-shutdown.test.ts';"),
    /outside src/u);
  assert.throws(() => auditMediaExecutionSource('library/query.js',
    "import 'data:text/javascript,globalThis.process.getBuiltinModule(\\'node:child_process\\').execFile(\\'calc\\')';"),
  /indirect execution bridge/u);
  assert.equal(auditMediaExecutionSource('library/query.js',
    "{ const key = 'left'; } { const key = 'right'; }"), false);
});
