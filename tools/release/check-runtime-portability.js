import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { runtimePath } from '../runtime-paths.js';
import { fileIdentity, json } from './materials.js';

const [directory, commit] = process.argv.slice(2);
const entries = await readdir(directory);
let baseline;
for (const os of ['ubuntu-24.04', 'windows-2025', 'macos-15']) {
  const prefix = `release-materials-${os}-${commit}-`;
  const latest = entries.filter(name => name.startsWith(prefix) && /^\d+$/u.test(name.slice(prefix.length)))
    .sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)))[0];
  assert.ok(latest, 'Missing package materials for ' + os);
  const root = path.join(directory, latest);
  const receipt = await json(path.join(root, 'release-package.receipt.json'));
  const filename = path.join(root, 'release-package/release.json');
  const identity = await fileIdentity(filename);
  assert.equal(receipt.manifest.sha256, identity.sha256);
  assert.equal(receipt.manifest.bytes, identity.bytes);
  const manifest = await json(filename);
  assert.equal(manifest.candidate.commit, commit);
  assert.deepEqual(receipt.candidate, manifest.candidate);
  const files = new Map(manifest.files.map(file => [file.path, file]));
  const generated = new Map();
  for (const source of files.keys()) {
    const target = runtimePath(source);
    if (!target) continue;
    const file = files.get(target);
    assert.ok(file?.sha256, `Missing ${target} in ${os}`);
    generated.set(target, file.sha256);
  }
  assert.ok(generated.size > 0);
  if (baseline) {
    assert.equal(generated.size, baseline.size);
    for (const [target, hash] of baseline) assert.equal(generated.get(target), hash, os + ': ' + target);
  } else baseline = generated;
}
console.log(`${baseline.size} generated runtime modules have identical bytes on all three platforms.`);
