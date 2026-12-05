import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileIdentity, nodeCommand, npmCli } from '../release/materials.js';

const root = await realpath(path.join(import.meta.dirname, '../..'));
const manifest = JSON.parse(await readFile(path.join(root, 'packages/plugin-sdk/package.json'), 'utf8'));
const consumer = await mkdtemp(path.join(tmpdir(), 'mediamanager-sdk-'));
try {
  const cli = await npmCli();
  await nodeCommand([cli, 'pack', '--workspace', manifest.name, '--pack-destination', consumer, '--silent'], { cwd: root });
  const archive = manifest.name.slice(1).replace('/', '-') + '-' + manifest.version + '.tgz';
  await writeFile(path.join(consumer, 'package.json'), '{"private":true,"type":"module"}\n');
  await nodeCommand([cli, 'install', './' + archive, '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: consumer });
  const installed = path.join(consumer, 'node_modules/@mediamanager/plugin-sdk');
  const materials = await mkdtemp(path.join(consumer, 'codec-sources-'));
  await promisify(execFile)('tar', ['-xf', path.join(installed, 'build-sources.tar.gz')], { cwd: materials, windowsHide: true });
  for (const entry of Object.values(manifest.exports)) {
    const source = path.join('packages/plugin-sdk', entry.replace(/\.js$/u, '.ts'));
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
  const sample = imports + '\nimport { StorageError } from "@mediamanager/plugin-sdk/storage/errors";\n'
    + 'const error = new StorageError("not-found", "SDK consumer");\n'
    + 'if (error.code !== "not-found") throw error;\n';
  await writeFile(path.join(consumer, 'consumer.mts'), sample);
  const compiler = path.join(root, 'node_modules/typescript/bin/tsc');
  await nodeCommand([compiler, '--strict', '--module', 'NodeNext', '--target', 'ESNext', '--verbatimModuleSyntax', 'consumer.mts'], { cwd: consumer });
  await nodeCommand(['consumer.mjs'], { cwd: consumer });
  // The host and the SDK must also share class identity inside the workspace.
  const sdk = await import('@mediamanager/plugin-sdk/storage/errors');
  const server = await import('../../src/storage/errors.js');
  assert.equal(sdk.StorageError, server.StorageError);
  console.log(`Installed, typechecked and imported ${Object.keys(manifest.exports).length} packed SDK subpaths.`);
} finally {
  await rm(consumer, { recursive: true, force: true });
}
