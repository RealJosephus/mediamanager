import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { nodeCommand, npmCli } from '../release/materials.js';

const root = await realpath(path.join(import.meta.dirname, '../..'));
const manifest = JSON.parse(await readFile(path.join(root, 'packages/plugin-sdk/package.json'), 'utf8'));
const consumer = await mkdtemp(path.join(tmpdir(), 'mediamanager-sdk-'));
try {
  const cli = await npmCli();
  await nodeCommand([cli, 'pack', '--workspace', manifest.name, '--pack-destination', consumer, '--silent'], { cwd: root });
  const archive = manifest.name.slice(1).replace('/', '-') + '-' + manifest.version + '.tgz';
  await writeFile(path.join(consumer, 'package.json'), '{"private":true,"type":"module"}\n');
  await nodeCommand([cli, 'install', './' + archive, '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: consumer });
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
