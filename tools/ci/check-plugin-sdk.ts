import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import ts from 'typescript';
import { fileIdentity, nodeCommand, npmCli } from '../release/materials.ts';
import { openConfiguredPluginHost } from '../../tests/plugins/configuration-host.ts';
import { createConfiguredStorage } from '../../src/storage-bootstrap.js';
import { LiveTvConfigurationStore } from '../../src/core/live-tv-configuration-store.js';

async function checkPluginLifecycle(directory: string, source: string, id: string, defaultEnabled = true) {
  const errors: unknown[] = [];
  const open = async () => {
    const onError = (error: unknown) => errors.push(error);
    const configurationDirectoryPath = path.join(directory, 'config');
    const host = await openConfiguredPluginHost({ directory, configurationDirectoryPath, preinstalled: false, onError });
    assert.ok(host);
    // Use the ordinary host services, with no companion packages preinstalled.
    // In particular a tuner must be able to acquire and release a Live TV read
    // and retain a storage generation during activation and after a restart.
    const liveTv = new LiveTvConfigurationStore({ configurationDirectoryPath, onError });
    let storage: Awaited<ReturnType<typeof createConfiguredStorage>> | undefined;
    const close = host.close.bind(host);
    const release = async () => {
      try { await close(); }
      finally {
        try { await liveTv.close(); }
        finally { await storage?.close(); }
      }
    };
    let closing: Promise<void> | undefined;
    host.close = () => closing ??= release();
    try {
      storage = await createConfiguredStorage(path.join(configurationDirectoryPath, 'storage.json'), { plugins: host });
      await host.connect({ liveTv, fileSystem: storage.fileSystem,
        metadataVfs: storage.metadataVfs, metadataIdentityMap: storage.metadataIdentityMap });
      return host;
    } catch (error) {
      await host.close();
      throw error;
    }
  };
  let host = await open();
  try {
    assert.deepEqual(host.list(), []);
    const initial = await host.install(source);
    assert.equal(initial.id, id);
    assert.equal(initial.enabled, defaultEnabled);
    assert.equal(initial.status, defaultEnabled ? 'active' : 'disabled');
    if (!defaultEnabled) assert.deepEqual(initial.extensions, []);
    const installed = defaultEnabled ? initial : await host.setEnabled(id, true);
    assert.equal(installed.digest, initial.digest);
    assert.equal(installed.status, 'active');
    assert.equal(host.nativeList().length, 1);
    const kinds = new Set(installed.extensions);
    const checkRegistrations = (active: boolean) => {
      assert.deepEqual(host.get(id).extensions, active ? installed.extensions : []);
      for (const kind of kinds) {
        const expected = active ? installed.extensions.filter(entry => entry === kind).length : 0;
        assert.equal(host.entries(kind).length, expected, `${id} ${kind} registrations`);
      }
    };
    checkRegistrations(true);
    assert.equal((await host.setEnabled(id, false)).status, 'disabled');
    checkRegistrations(false);
    await host.close();
    host = await open();
    assert.equal(host.get(id).status, 'disabled');
    checkRegistrations(false);
    assert.equal((await host.setEnabled(id, true)).status, 'active');
    checkRegistrations(true);
    await host.close();
    host = await open();
    assert.equal(host.get(id).status, 'active');
    assert.equal(host.get(id).digest, installed.digest);
    checkRegistrations(true);
    assert.equal((await host.uninstall(id)).status, 'uninstalled');
    checkRegistrations(false);
    await host.close();
    host = await open();
    assert.equal(host.get(id).installed, false);
    assert.deepEqual(host.nativeList(), []);
    checkRegistrations(false);
    const restored = await host.install(source);
    assert.equal(restored.digest, initial.digest);
    assert.equal(restored.status, 'disabled');
    checkRegistrations(false);
    assert.equal((await host.setEnabled(id, true)).status, 'active');
    checkRegistrations(true);
    assert.equal((await host.uninstall(id)).status, 'uninstalled');
    checkRegistrations(false);
  } finally {
    await host.close();
  }
  assert.deepEqual(errors, [], `Unexpected diagnostics for ${id}`);
}

const root = await realpath(path.join(import.meta.dirname, '../..'));
const manifest: typeof import('../../packages/plugin-sdk/package.json') = JSON.parse(await readFile(path.join(root, 'packages/plugin-sdk/package.json'), 'utf8'));
const scratch = await realpath(await mkdtemp(path.join(tmpdir(), 'mediamanager-sdk-')));
const consumer = path.join(scratch, 'consumer');
const previous = 'retired-' + randomUUID();
const retired = [
  path.join(root, 'packages/plugin-sdk', previous + '.d.ts'),
  path.join(root, 'src/sdk-types', previous + '.d.ts'),
  path.join(root, 'src/sdk-types', previous + '.json'),
];
const created = [];
try {
  await mkdir(consumer);
  for (const file of retired) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, file.endsWith('.json') ? '{}' : 'export * from "./removed-entry.js";\n', { flag: 'wx' });
    created.push(file);
  }
  const cli = await npmCli();
  await nodeCommand([cli, 'pack', '--workspace', manifest.name, '--pack-destination', consumer, '--silent'], { cwd: root });
  for (const file of retired) await assert.rejects(lstat(file), { code: 'ENOENT' });
  const archive = manifest.name.slice(1).replace('/', '-') + '-' + manifest.version + '.tgz';
  await writeFile(path.join(consumer, 'package.json'), '{"private":true,"type":"module"}\n');
  await nodeCommand([cli, 'install', './' + archive, '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: consumer });
  const installed = path.join(consumer, 'node_modules/@mediamanager/plugin-sdk');
  const materials = await mkdtemp(path.join(consumer, 'codec-sources-'));
  await promisify(execFile)('tar', ['-xf', path.join(installed, 'build-sources.tar.gz')], { cwd: materials, windowsHide: true });
  const publicSources = Object.values(manifest.exports).map(entry => path.join('packages/plugin-sdk', entry.replace(/\.js$/u, '.ts')));
  for (const source of [...publicSources, 'tools/build.ts', 'tools/cli-entry.ts', 'tools/runtime-paths.ts', 'tools/pack-plugin-sdk.ts']) {
    assert.deepEqual(await readFile(path.join(materials, source)), await readFile(path.join(root, source)));
  }
  const codec = JSON.parse(await readFile(path.join(materials, 'tools/archive-codec-sources.json'), 'utf8'));
  for (const entry of codec.sourceArchives) {
    const file = path.join(materials, 'tests/storage/fixtures/archive-codec-current/source-archives', entry.archiveName);
    const identity = await fileIdentity(file);
    assert.equal(identity.sha256, entry.sha256);
    assert.equal(identity.bytes, entry.bytes);
  }
  const compiler = path.join(root, 'node_modules/typescript/bin/tsc');
  // PLG-6: verify the unpacked SDK build-sources archive plus bundled server-runtime
  // rebuilds cleanly outside the git checkout per packages/plugin-sdk/README.md.
  await cp(path.join(installed, 'node_modules/@mediamanager/server-runtime'), path.join(materials, 'src'), { recursive: true });
  const materialsModules = path.join(materials, 'node_modules');
  await mkdir(path.join(materialsModules, '@mediamanager'), { recursive: true });
  const linkKind = process.platform === 'win32' ? 'junction' : 'dir';
  for (const entry of await readdir(path.join(root, 'node_modules'), { withFileTypes: true })) {
    if (entry.name === '@mediamanager' || entry.name.startsWith('.')) continue;
    await symlink(path.join(root, 'node_modules', entry.name), path.join(materialsModules, entry.name), linkKind);
  }
  const serverManifest: typeof import('../../package.json') = JSON.parse(await readFile(path.join(materials, 'package.json'), 'utf8'));
  for (const dependency of Object.keys(serverManifest.dependencies).filter(name => name.startsWith('@mediamanager/'))) {
    await symlink(path.join(root, 'node_modules', dependency), path.join(materialsModules, dependency), linkKind);
  }
  await symlink(path.join(materials, 'packages/plugin-sdk'), path.join(materialsModules, '@mediamanager/plugin-sdk'), linkKind);
  await symlink(path.join(materials, 'src'), path.join(materialsModules, '@mediamanager/server-runtime'), linkKind);
  await nodeCommand(['tools/build.ts'], { cwd: materials });

  const imports = Object.keys(manifest.exports).map((name, i) =>
    'import * as api' + i + ' from ' + JSON.stringify(manifest.name + name.slice(1)) + ';').join('\n');
  await writeFile(path.join(consumer, 'exports.mts'), imports + '\nimport "./consumer.mjs";\n');
  await copyFile(path.join(root, 'tests/release/fixtures/plugin-sdk-consumer.mts'), path.join(consumer, 'consumer.mts'));
  await nodeCommand([compiler, '--strict', '--module', 'NodeNext', '--target', 'ESNext',
    '--verbatimModuleSyntax', '--noUncheckedSideEffectImports', 'exports.mts', 'consumer.mts'], { cwd: consumer });
  await nodeCommand(['exports.mjs'], { cwd: consumer });

  // Build each plugin outside the checkout with only its declared packages and Node types.
  // Install the emitted package into a separate host with no preinstalled plugins.
  async function collectPluginSources(directory: string, out: string[] = []): Promise<string[]> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await collectPluginSources(full, out);
      else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(full);
    }
    return out;
  }
  const packageName = (specifier: string) => specifier.startsWith('@')
    ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];

  const pluginDirs = (await readdir(path.join(root, 'plugins'), { withFileTypes: true }))
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort();
  assert.ok(pluginDirs.length > 0, 'Expected first-party plugin directories.');
  let totalPluginSources = 0;
  for (const slug of pluginDirs) {
    const sourcePluginDir = path.join(root, 'plugins', slug);
    const pluginManifest = JSON.parse(await readFile(path.join(sourcePluginDir, 'package.json'), 'utf8')) as {
      mediamanager: { defaultEnabled?: boolean };
      dependencies?: Record<string, string>;
    };
    const declaredDeps = new Set(Object.keys(pluginManifest.dependencies ?? {}));
    // Neither the compiler nor the host may resolve imports through the SDK consumer's node_modules.
    const isolated = path.join(scratch, 'isolated-' + slug);
    assert.ok(declaredDeps.has(manifest.name), `Missing SDK dependency in ${slug}`);
    assert.ok(!slug.endsWith('-official'), `Unexpected plugin suffix in ${slug}`);
    for (const dep of declaredDeps) {
      if (dep.startsWith('@mediamanager/') && dep !== manifest.name) {
        throw new Error(`Plugin '${slug}' depends directly on '${dep}'.`);
      }
    }
    const isolatedPlugin = path.join(isolated, 'plugin');
    await cp(sourcePluginDir, isolatedPlugin, {
      recursive: true,
      filter: source => !source.endsWith('node_modules') && !source.endsWith('.js') && !source.endsWith('.d.ts'),
    });
    const tsFiles = await collectPluginSources(isolatedPlugin);
    assert.ok(tsFiles.length > 0, `Expected TypeScript sources in plugin '${slug}'.`);
    totalPluginSources += tsFiles.length;

    // Static import audit: block relative escapes, sibling plugins, server-runtime, and undeclared packages.
    for (const file of tsFiles) {
      const sourceText = await readFile(file, 'utf8');
      for (const { fileName: specifier } of ts.preProcessFile(sourceText, true, true).importedFiles) {
        if (specifier.startsWith('.')) {
          const resolved = path.resolve(path.dirname(file), specifier);
          const rel = path.relative(isolatedPlugin, resolved);
          if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
            throw new Error(`Plugin '${slug}' escapes its package root via '${specifier}' in ${path.basename(file)}.`);
          }
          continue;
        }
        if (specifier.startsWith('node:')) continue;
        const pkg = packageName(specifier);
        if (declaredDeps.has(pkg)) continue;
        throw new Error(`Plugin '${slug}' imports undeclared package '${specifier}' in ${path.basename(file)}.`);
      }
    }

    const isolatedModules = path.join(isolated, 'node_modules');
    await mkdir(path.join(isolatedModules, '@mediamanager'), { recursive: true });
    await mkdir(path.join(isolatedModules, '@types'), { recursive: true });
    await symlink(installed, path.join(isolatedModules, '@mediamanager/plugin-sdk'), linkKind);
    await symlink(path.join(root, 'node_modules/@types/node'), path.join(isolatedModules, '@types/node'), linkKind);
    for (const dep of declaredDeps) {
      if (dep === manifest.name || dep === '@types/node') continue;
      const sourceDep = path.join(root, 'node_modules', ...dep.split('/'));
      const targetDep = path.join(isolatedModules, ...dep.split('/'));
      await mkdir(path.dirname(targetDep), { recursive: true });
      await symlink(sourceDep, targetDep, linkKind);
    }
    await nodeCommand([compiler, '--strict', '--module', 'NodeNext', '--target', 'ESNext',
      '--verbatimModuleSyntax', '--noUncheckedSideEffectImports', '--erasableSyntaxOnly',
      '--resolveJsonModule', '--typeRoots', './node_modules/@types', ...tsFiles], { cwd: isolated });
    const release = path.join(scratch, 'release-' + slug);
    await cp(isolatedPlugin, release, { recursive: true, filter: source => !source.endsWith('.ts') });
    await checkPluginLifecycle(path.join(scratch, 'host-' + slug), release, slug, pluginManifest.mediamanager.defaultEnabled);
    console.log(`Verified standalone installation, disable, enable, restart and removal for ${slug}.`);
  }

  // The host and the SDK must also share class identity inside the workspace.
  const sdk = await import('@mediamanager/plugin-sdk/storage/errors');
  const server = await import('../../src/storage/errors.js');
  assert.equal(sdk.StorageError, server.StorageError);
  console.log(`Installed, rebuilt source archive, typechecked ${Object.keys(manifest.exports).length} SDK subpaths, and isolated-compiled ${pluginDirs.length} plugins (${totalPluginSources} TS sources).`);
} finally {
  for (const file of created) await rm(file, { force: true });
  await rm(scratch, { recursive: true, force: true });
}
