import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import { fixtureObject, fixtureRows, requireFixture } from '../helpers/required-fixture.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const digest = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const manifests = {
  readers: new URL('./fixtures/readers/provenance.json', import.meta.url),
  'playlist-layouts': new URL('./fixtures/playlist-layouts/provenance.json', import.meta.url),
};
interface RecordedInput {
  filename: string;
  sha256: string;
}

interface ConsumerProvenance {
  files: (RecordedInput & { source: string })[];
  references: RecordedInput[];
  originalFixturesUnchanged: boolean;
  candidateVerified: boolean;
  phaseAcceptance: boolean;
}

async function recordedSource(descriptor: RecordedInput) {
  try {
    return await readFile(descriptor.filename);
  } catch (error) {
    if (failureProperty(error, 'code') !== 'ENOENT') throw error;
    const archive = process.env.MEDIAMANAGER_RECORDED_SOURCE_ARCHIVE;
    assert.ok(archive, descriptor.filename + ' requires the recorded source archive');
    assert.match(descriptor.sha256, /^[a-f0-9]{64}$/u);
    return readFile(path.join(archive, descriptor.sha256));
  }
}
export async function consumerFixture(kind: keyof typeof manifests) {
  const manifest = manifests[kind];
  const root = new URL('.', manifest);
  const provenance: ConsumerProvenance = JSON.parse(await readFile(manifest, 'utf8'));
  assert.equal(provenance.originalFixturesUnchanged, true);
  assert.equal(provenance.candidateVerified, false);
  assert.equal(provenance.phaseAcceptance, false);
  const result: Record<string, unknown> & { provenance: ConsumerProvenance } = { provenance };
  for (const file of provenance.files) {
    const bytes = await readFile(new URL(file.filename, root));
    assert.equal(digest(bytes), file.sha256, file.filename);
    assert.equal(digest(await readFile(file.source)), file.sha256, file.source);
    result[file.filename.replace(/\.json$/u, '')] = JSON.parse(bytes.toString('utf8'), (_, value) => value?.$integer ? BigInt(value.$integer) : value);
  }
  for (const reference of provenance.references) {
    const bytes = await readFile(reference.filename);
    assert.equal(digest(bytes), reference.sha256, reference.filename);
    const record: { passed: boolean; sourceFiles: RecordedInput[]; dotnet: RecordedInput;
      jellyfinDll: RecordedInput; oracleAssembly: RecordedInput } = JSON.parse(bytes.toString('utf8'));
    if (!reference.filename.endsWith('/record.json')) continue;
    assert.equal(record.passed, true);
    for (const descriptor of record.sourceFiles)
      assert.equal(digest(await recordedSource(descriptor)), descriptor.sha256, descriptor.filename);
    for (const descriptor of [record.dotnet, record.jellyfinDll, record.oracleAssembly])
      assert.equal(digest(await readFile(descriptor.filename)), descriptor.sha256, descriptor.filename);
  }
  if (result.native) {
    const native = fixtureObject(result.native);
    const input = requireFixture(provenance.files.find(file => file.filename === 'input.json'), 'recorded consumer input');
    assert.equal(native.inputSha256, input.sha256);
    for (const assembly of fixtureRows(native.assemblies ?? [])) {
      if (!assembly.filename) continue;
      assert.ok(typeof assembly.filename === 'string');
      assert.equal(digest(await readFile(assembly.filename)), assembly.sha256, assembly.filename);
    }
  }
  return result;
}
