import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileIdentity, nodeCommand, npmCli } from '../release/materials.ts';

const root = await realpath(path.join(import.meta.dirname, '../..'));
const manifest: typeof import('../../packages/plugin-sdk/package.json') = JSON.parse(await readFile(path.join(root, 'packages/plugin-sdk/package.json'), 'utf8'));
const consumer = await mkdtemp(path.join(tmpdir(), 'mediamanager-sdk-'));
const previous = 'retired-' + randomUUID();
const retired = [
  path.join(root, 'packages/plugin-sdk', previous + '.d.ts'),
  path.join(root, 'src/sdk-types', previous + '.d.ts'),
  path.join(root, 'src/sdk-types', previous + '.json'),
];
const created = [];
try {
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
  const imports = Object.keys(manifest.exports).map((name, i) =>
    'import * as api' + i + ' from ' + JSON.stringify(manifest.name + name.slice(1)) + ';').join('\n');
  await writeFile(path.join(consumer, 'exports.mts'), imports + '\nimport "./consumer.mjs";\n');
  await copyFile(path.join(root, 'tests/release/fixtures/plugin-sdk-consumer.mts'), path.join(consumer, 'consumer.mts'));
  const compiler = path.join(root, 'node_modules/typescript/bin/tsc');
  await nodeCommand([compiler, '--strict', '--module', 'NodeNext', '--target', 'ESNext',
    '--verbatimModuleSyntax', '--noUncheckedSideEffectImports', 'exports.mts', 'consumer.mts'], { cwd: consumer });
  await nodeCommand(['exports.mjs'], { cwd: consumer });
  // Every first-party plugin must compile strictly outside the repository using
  // only the packed SDK and declared public dependencies (no root src/ access).
  const copiedPlugins = path.join(consumer, 'plugins');
  await cp(path.join(root, 'plugins'), copiedPlugins, {
    recursive: true,
    filter: source => !source.endsWith('node_modules') && !source.endsWith('.js') && !source.endsWith('.d.ts'),
  });
  const pluginTsFiles: string[] = [];
  async function collectPluginSources(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await collectPluginSources(full);
      else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) pluginTsFiles.push(full);
    }
  }
  await collectPluginSources(copiedPlugins);
  assert.ok(pluginTsFiles.length > 0, 'Expected first-party plugin TypeScript sources.');
  await nodeCommand([compiler, '--strict', '--noEmit', '--module', 'NodeNext', '--target', 'ESNext',
    '--verbatimModuleSyntax', '--noUncheckedSideEffectImports', '--erasableSyntaxOnly',
    '--resolveJsonModule', ...pluginTsFiles], { cwd: consumer });
  // The host and the SDK must also share class identity inside the workspace.
  const sdk = await import('@mediamanager/plugin-sdk/storage/errors');
  const server = await import('../../src/storage/errors.js');
  assert.equal(sdk.StorageError, server.StorageError);
  console.log(`Installed, typechecked and imported ${Object.keys(manifest.exports).length} packed SDK subpaths and ${pluginTsFiles.length} first-party plugin sources.`);
} finally {
  for (const file of created) await rm(file, { force: true });
  await rm(consumer, { recursive: true, force: true });
}
