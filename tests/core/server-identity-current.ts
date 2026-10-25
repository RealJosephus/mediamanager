import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeFile } from '../../tools/validation/inventory.ts';
import { verifyNativeBuild } from '../../tools/validation/native-build-inputs.ts';
import { compileOracle, recordOracle } from '../../tools/validation/oracle.ts';
import { assertValidationOutputChild, validationOutputRoot } from '../../tools/validation/paths.ts';
import { requireFixture } from '../helpers/required-fixture.ts';
import type { FileAccess, IdentitySample } from './fixtures/server-identity/current/observations.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
const fixture = new URL('./fixtures/server-identity/', import.meta.url);
const inputFile = new URL('current/input.json', fixture);
const inputBytes = await readFile(inputFile);
export const input: typeof import('./fixtures/server-identity/current/input.json') = JSON.parse(inputBytes.toString('utf8'));
const sha = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');

interface NativeIdentityResult extends IdentitySample {
  filename: string;
  accessibleControl: IdentitySample | null;
  fileSharing: {
    before: { read: FileAccess; sharedWrite: FileAccess; exclusiveWrite: FileAccess };
  } | null;
}

interface NativeIdentityReport<Row> {
  actualDeviceId: boolean;
  actualFiles: boolean;
  inputSha256: string;
  assemblies: Array<{ filename: string; sha256: string }>;
  results: Row[];
}

type NativeConsumerResult = Pick<IdentitySample, 'name' | 'value' | 'cachedValue' | 'reopenedValue' | 'validGuid'>
  & { beforeBytes: string; afterBytes: string };

let pending: ReturnType<typeof capture> | undefined;
export const currentServerIdentity = () => pending ??= capture();

export async function consumeServerIdentityFiles(samples: Array<{ filename: string; name: string ; serverId?: string; }>, output: string) {
  const { native } = await currentServerIdentity();
  assertValidationOutputChild(output); await mkdir(output);
  const inputs: Array<(typeof samples)[number] & {
    root: string;
    bytes: string;
    source: Awaited<ReturnType<typeof describeFile>>;
    copy: Awaited<ReturnType<typeof describeFile>>;
  }> = [];
  for (const sample of samples) {
    const bytes = await readFile(sample.filename), root = path.join(output, sample.name);
    assertValidationOutputChild(root);
    await mkdir(path.join(root, 'data/data'), { recursive: true });
    const filename = path.join(root, 'data/data/device.txt'); await writeFile(filename, bytes, { flag: 'wx' });
    inputs.push({ ...sample, root, bytes: bytes.toString('base64'), source: await describeFile(sample.filename), copy: await describeFile(filename) });
  }
  const input = path.join(output, 'consumer-input.json');
  const inputBytes = Buffer.from(JSON.stringify(inputs, null, 2) + '\n'); await writeFile(input, inputBytes, { flag: 'wx' });
  const directory = path.join(output, 'native-reader');
  const recording = await recordOracle({ project: fileURLToPath(new URL('current-consumer/Oracle.csproj', fixture)),
    output: directory, args: [input, '{output}/native.json'] });
  const filename = path.join(directory, 'native.json'), bytes = await readFile(filename);
  const consumed: NativeIdentityReport<NativeConsumerResult> = JSON.parse(bytes.toString('utf8'));
  const proof = { inputs, input: await describeFile(input), recording, output: await describeFile(filename), consumed,
    actualNativeRead: true, phaseAcceptance: false, releaseAcceptance: false };
  await writeFile(path.join(output, 'proof.json'), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' });
  assert.equal(recording.passed, true); assert.equal(recording.build.status, 0); assert.equal(recording.process!.status, 0);
  assert.equal(recording.outputs.find(entry => entry.filename === filename)?.sha256, sha(bytes));
  assert.equal(consumed.inputSha256, sha(inputBytes));
  assert.equal(consumed.actualDeviceId, true); assert.equal(consumed.actualFiles, true);
  assert.deepEqual(consumed.results.map(row => row.name), samples.map((row) => row.name));
  for (const assembly of consumed.assemblies) {
    assert.equal((await describeFile(assembly.filename)).sha256, assembly.sha256);
  }
  const deviceAssembly = consumed.assemblies.find(entry => path.basename(entry.filename) === 'Emby.Server.Implementations.dll');
  assert.ok(deviceAssembly);
  const producerAssembly = requireFixture(native.assemblies.find(entry => path.basename(entry.filename) === 'Emby.Server.Implementations.dll'),
    'native DeviceId producer assembly');
  assert.equal(deviceAssembly.sha256, producerAssembly.sha256);
  for (const row of consumed.results) {
    const expected: (typeof inputs)[number] | undefined = inputs.find(candidate => candidate.name === row.name);
    assert.ok(expected, row.name);
    assert.equal(row.value, expected.serverId, row.name); assert.equal(row.cachedValue, row.value, row.name);
    assert.equal(row.reopenedValue, row.value, row.name); assert.equal(row.validGuid, true, row.name);
    assert.equal(row.beforeBytes, expected.bytes, row.name); assert.equal(row.afterBytes, row.beforeBytes, row.name);
  }
  return proof;
}

async function capture() {
  const profile: typeof import('./fixtures/server-identity/current-profile.json') = JSON.parse(await readFile(new URL('current-profile.json', fixture), 'utf8'));
  const output = path.join(validationOutputRoot(), 'server-identity-current-' + randomUUID());
  assertValidationOutputChild(output); await mkdir(output);
  const initialReport = { schemaVersion: 1, scope: profile.scope, inputs: [] as Array<{ available: true; kind: "file"; bytes: number; sha256: string; filename: string; role: string; }>, sourceBindings: [] as Array<{ relativePath: string; source: unknown }>, captures: [] as Array<{ label: string; record: Awaited<ReturnType<Awaited<ReturnType<typeof compileOracle>>['record']>>; observation: Awaited<ReturnType<typeof describeFile>> }>,
    nativeExecutionRecorded: false, phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & {
    build?: { identitySha256: string; runtimeEntriesSha256: unknown; receipt: Awaited<ReturnType<typeof describeFile>> };
    error?: { name: unknown; message: unknown; stack: unknown; };
  } = initialReport;
  try {
    for (const expected of profile.inputs) {
      const actual = await describeFile(fileURLToPath(new URL(expected.filename, fixture)));
      assert.equal(actual.available, true, expected.filename);
      assert.equal(actual.bytes, expected.bytes, expected.filename);
      assert.equal(actual.sha256, expected.sha256, expected.filename);
      report.inputs.push({ role: expected.role, ...actual });
    }
    const build = await verifyNativeBuild();
    report.build = { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256,
      receipt: await describeFile(path.join(build.root, 'receipts/build-receipt.json')) };
    const manifest = JSON.parse(await readFile(path.join(build.root, 'source-offer/jellyfin-source-manifest.json'), 'utf8'));
    for (const relative of profile.sourcePaths) {
      const expected = manifest.files.find((entry: { path: string }) => entry.path === relative); assert.ok(expected, relative);
      const source = await describeFile(path.join(build.root, 'source', relative));
      assert.equal(source.sha256, expected.sha256, relative);
      report.sourceBindings.push({ relativePath: relative, source });
    }
    const project = fileURLToPath(new URL('current/Oracle.csproj', fixture));
    const oracle = await compileOracle({ project, output: path.join(output, 'build') });
    const observations: NativeIdentityReport<NativeIdentityResult>[] = [];
    for (const label of ['initial', 'repeat']) {
      const directory = path.join(output, label);
      const record = await oracle.record({ output: directory, args: [fileURLToPath(inputFile), '{output}/native.json'] });
      const filename = path.join(directory, 'native.json'), bytes = await readFile(filename);
      const native: NativeIdentityReport<NativeIdentityResult> = JSON.parse(bytes.toString('utf8'));
      report.captures.push({ label, record, observation: await describeFile(filename) });
      assert.equal(record.passed, true); assert.equal(record.build.status, 0); assert.equal(record.process!.status, 0);
      assert.equal(record.outputs.find(entry => entry.filename === filename)?.sha256, sha(bytes));
      assert.equal(native.inputSha256, sha(inputBytes));
      assert.equal(native.actualDeviceId, true); assert.equal(native.actualFiles, true);
      assert.deepEqual(native.results.map(row => row.name), input.map((row) => row.name));
      for (const assembly of native.assemblies) {
        const actual = await describeFile(assembly.filename);
        assert.equal(actual.available, true); assert.equal(actual.sha256, assembly.sha256, assembly.filename);
      }
      const deviceAssembly = native.assemblies.find(entry => path.basename(entry.filename) === 'Emby.Server.Implementations.dll');
      assert.ok(deviceAssembly);
      assert.equal(deviceAssembly.sha256, (await describeFile(path.join(build.runtime, 'Emby.Server.Implementations.dll'))).sha256);
      observations.push(native);
    }
    report.nativeExecutionRecorded = true;
    return { native: observations[0], repeat: observations[1], record: report.captures[0].record, output, report };
  } catch (error) { report.error = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') }; throw error; }
  finally { await writeFile(path.join(output, 'capture-report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' }); }
}
