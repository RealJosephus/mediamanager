import { isCliEntry } from '../cli-entry.ts';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { isJsonObject } from '../validation/json-object.ts';
import { runtimePath } from '../runtime-paths.ts';
import { fileIdentity, json } from './materials.ts';

const expectedSharpComponents: Record<string, string> = {
  'ubuntu-24.04': '@img/sharp-libvips-linux-x64',
  'windows-2025': '@img/sharp-win32-x64',
  'macos-15': '@img/sharp-libvips-darwin-arm64',
};

export async function verifyRuntimePortability(directory: string, commit: string) {
  const entries = await readdir(directory);
  let baseline: Map<string, string> | undefined;
  for (const os of ['ubuntu-24.04', 'windows-2025', 'macos-15']) {
    const prefix = `release-materials-${os}-${commit}-`;
    const latest = entries.filter(name => name.startsWith(prefix) && /^\d+$/u.test(name.slice(prefix.length)))
      .sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)))[0];
    assert.ok(latest, 'Missing package materials for ' + os);
    const root = path.join(directory, latest);
    const receipt: unknown = await json(path.join(root, 'release-package.receipt.json'));
    assert.ok(isJsonObject(receipt) && isJsonObject(receipt.manifest), 'Invalid release material receipt for ' + os);
    const filename = path.join(root, 'release-package/release.json');
    const identity = await fileIdentity(filename);
    assert.equal(receipt.manifest.sha256, identity.sha256);
    assert.equal(receipt.manifest.bytes, identity.bytes);
    const manifest: unknown = await json(filename);
    assert.ok(isJsonObject(manifest) && isJsonObject(manifest.candidate) && Array.isArray(manifest.files), 'Invalid release manifest for ' + os);
    assert.equal(manifest.candidate.commit, commit);
    assert.deepEqual(receipt.candidate, manifest.candidate);
    const files = new Map<string, Record<string, unknown>>();
    for (const file of manifest.files) {
      assert.ok(isJsonObject(file) && typeof file.path === 'string', 'Invalid release file entry for ' + os);
      assert.ok(!files.has(file.path), 'Duplicate release path: ' + file.path);
      files.set(file.path, file);
    }
    assert.ok(Array.isArray(manifest.dependencies) && manifest.dependencies.length > 0, 'Missing manifest.dependencies in ' + os);
    assert.deepEqual(manifest.unresolvedDeclaredDependencyLicenseTexts, [], 'Unresolved dependency license texts in ' + os);
    const sharpNotice = [...files.keys()].find((filePath) => /^tools\/release\/source-materials\/sharp-[^/]+\/recipes\/THIRD-PARTY-NOTICES\.md$/u.test(filePath));
    assert.ok(sharpNotice, 'Missing current Sharp THIRD-PARTY-NOTICES.md in ' + os);
    let matchedComponent = false;
    const expectedComponent = expectedSharpComponents[os];
    for (const dependency of manifest.dependencies) {
      assert.ok(isJsonObject(dependency) && typeof dependency.name === 'string', 'Invalid dependency entry in ' + os);
      const licenses = Array.isArray(dependency.licenses) ? dependency.licenses.filter((value): value is string => typeof value === 'string') : [];
      const licenseTexts = Array.isArray(dependency.licenseTexts) ? dependency.licenseTexts.filter((value): value is string => typeof value === 'string') : [];
      const sourceNotices: string[] = [];
      const sourceTexts: string[] = [];
      if (Array.isArray(dependency.licenseSources)) {
        for (const source of dependency.licenseSources) {
          if (!isJsonObject(source)) continue;
          if (Array.isArray(source.licenseTexts)) {
            for (const item of source.licenseTexts) if (typeof item === 'string') sourceTexts.push(item);
          }
          if (Array.isArray(source.notices)) {
            for (const item of source.notices) if (typeof item === 'string') sourceNotices.push(item);
          }
        }
      }
      for (const reference of [...licenses, ...licenseTexts, ...sourceTexts, ...sourceNotices]) {
        const entry = files.get(reference);
        assert.ok(entry && !entry.kind, `${os}: missing referenced dependency license file ${reference} for ${dependency.name}`);
      }
      if (dependency.name === expectedComponent) {
        assert.ok(licenses.includes(sharpNotice), `${os}: ${dependency.name} licenses missing ${sharpNotice}`);
        assert.ok(sourceNotices.includes(sharpNotice), `${os}: ${dependency.name} licenseSources.notices missing ${sharpNotice}`);
        matchedComponent = true;
      }
    }
    assert.ok(matchedComponent, `${os}: missing Sharp platform dependency ${expectedComponent}`);
    const generated = new Map<string, string>();
    for (const source of files.keys()) {
      const target = runtimePath(source);
      if (!target) continue;
      const file = files.get(target);
      assert.ok(file && !file.kind && typeof file.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(file.sha256), `Missing ${target} in ${os}`);
      generated.set(target, file.sha256);
    }
    assert.ok(generated.size > 0);
    if (baseline) {
      assert.equal(generated.size, baseline.size);
      for (const [target, hash] of baseline) assert.equal(generated.get(target), hash, os + ': ' + target);
    } else baseline = generated;
  }
  assert.ok(baseline);
  return baseline.size;
}

if (isCliEntry(import.meta)) {
  const count = await verifyRuntimePortability(process.argv[2], process.argv[3]);
  console.log(`${count} generated runtime modules have identical bytes on all three platforms.`);
}
