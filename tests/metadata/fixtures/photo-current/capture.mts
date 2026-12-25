import assert from 'node:assert/strict';
import { createHash, randomUUID, type BinaryLike } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeFile, type FileDescription } from '../../../../tools/validation/file-inputs.ts';
import { failureProperty } from '../../../../src/core/operation-failure.js';
import { fixtureArray, fixtureObject, fixtureRows, fixtureString, requireFixture } from '../../../helpers/required-fixture.ts';
import { verifyNativeBuild } from '../../../../tools/validation/native-build-inputs.ts';
import { recordOracle } from '../../../../tools/validation/oracle.ts';
import { assertValidationOutputChild, validationOutputRoot } from '../../../../tools/validation/paths.ts';

interface PhotoInputs {
  provider: typeof import('../photo-provider/input.json');
  comment: typeof import('../photo-provider/user-comment/input.json');
  edges: typeof import('./edges-input.json');
  dto: typeof import('../../../library/fixtures/photo-dto/input.json');
  'custom-lifecycle': typeof import('../custom-image-lifecycle/input.json');
  'dynamic-host': typeof import('../dynamic-image-host/input.json');
}
type PhotoKind = keyof PhotoInputs;
type SourceImage = { path: string; type: string; dateModified: string; Width: number; Height: number; BlurHash: string | null };
interface ProviderObservation {
  name: string; sourceSha256: string; update: number; exception: string | null; errorOccurred: boolean;
  fallbackCalls: number; errorCount: number; isoOverflow: boolean; errors: unknown[];
  item: Record<string, unknown> & { images: SourceImage[]; dateCreatedTicks: string; premiereDateTicks: string | null };
}
interface NativeResults {
  provider: { localUtcOffset: string; results: ProviderObservation[]; changes: Array<{ deltaTicks: number; exists: boolean; changed: boolean }> };
  comment: { localUtcOffset: string; results: ProviderObservation[] };
  edges: { results: Array<{ source: string; update: number; statCalls: number;
    images: Array<{ Path: string; Width: number; Height: number; BlurHash: string | null; dateModified: string }> }> };
  dto: { results: Array<{ name: string; wire?: Record<string, unknown>; ratio?: number | null; calls?: number }> };
  'custom-lifecycle': { sqlite: { resolverObserved: boolean }; results: Array<{ name: string; errorOccurred: boolean; calls: unknown[]; saves: unknown[];
    storedImages: Array<{ path: string; type: string; width: number; height: number; blurhash: string | null }>;
    stampChanged: boolean; Overview: string | null; updateType: number | null }> };
  'dynamic-host': { results: Array<Record<string, unknown> & { name: string; streams: boolean[]; selected: string[]; eligible: string[] }> };
}
type NativePhoto<Kind extends PhotoKind> = NativeResults[Kind] & {
  inputSha256: string; assemblies: Array<{ name: string; sha256: string }>;
};
interface PhotoReport {
  schemaVersion: number; kind: PhotoKind; identity: string; inputSha256: string; scope: string;
  inputs: Array<FileDescription & { role: string }>; sourceBindings: Array<{ relativePath: string; source: FileDescription }>;
  captures: Array<{ label: string; record: Awaited<ReturnType<typeof recordOracle>>; observation: FileDescription }>;
  historicalRecordingReused: boolean; nativeExecutionRecorded: boolean; phaseAcceptance: boolean; releaseAcceptance: boolean;
  build?: { identitySha256: string; runtimeEntriesSha256: unknown; receipt: FileDescription };
  independentNativeCapturesAgree?: boolean;
  error?: { name: unknown; message: unknown; stack: unknown };
}
interface PhotoCapture<Kind extends PhotoKind> { native: NativePhoto<Kind>; input: PhotoInputs[Kind]; output: string; report: PhotoReport }

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
export const root = new URL('./', import.meta.url);
export const photoRoot = new URL('../photo-provider/', root);
export const profile: typeof import('./current-profile.json') = JSON.parse(await readFile(new URL('./current-profile.json', import.meta.url), 'utf8'));
export const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
process.env.TZ = profile.timezone;

const definitions = {
  provider: { input: new URL('../photo-provider/input.json', root), assets: new URL('../photo-provider/assets/', root) },
  comment: { input: new URL('../photo-provider/user-comment/input.json', root), assets: new URL('../photo-provider/user-comment/', root) },
  edges: { input: new URL('./edges-input.json', import.meta.url) },
  dto: { input: new URL('../../../library/fixtures/photo-dto/input.json', root) },
  'custom-lifecycle': { input: new URL('../custom-image-lifecycle/input.json', root) },
  'dynamic-host': { input: new URL('../dynamic-image-host/input.json', root) },
};
const poster = new URL('../../../images/fixtures/http/poster.png', root);
const pending = new Map<PhotoKind, Promise<PhotoCapture<PhotoKind>>>();
const json = (value: unknown) => JSON.stringify(value, (_, entry) => typeof entry === 'bigint' ? entry.toString() : entry, 2) + '\n';

function businessProjection(kind: PhotoKind, native: NativePhoto<PhotoKind>) {
  const results = fixtureRows(native, 'results').map(sample => {
    if (kind === 'provider' || kind === 'comment') {
      const { exception, errors, errorCount, isoOverflow, item, ...retained } = sample;
      const { communityRatingBits, dateCreatedKind, premiereDateKind, ...fields } = fixtureObject(item);
      return { ...retained, item: fields };
    }
    if (kind === 'custom-lifecycle') {
      const { exception, ...retained } = sample;
      return retained;
    }
    return sample;
  });
  return { results, ...('changes' in native ? { changes: native.changes } : {}) };
}

function argumentsFor(kind: PhotoKind, input: string, definition: { input: URL; assets?: URL }) {
  if (kind === 'provider' || kind === 'comment') return [input, fileURLToPath(requireFixture(definition.assets, kind + ' assets')), '{output}/native.json'];
  if (kind === 'edges') return ['{output}/native.json', input];
  if (kind === 'dto') return ['{output}/native.json', input];
  if (kind === 'custom-lifecycle') return [input, '{output}/native.json', '{output}/cases', fileURLToPath(poster)];
  if (kind === 'dynamic-host') return [input, '{output}/cases', '{output}/native.json'];
  throw new Error('Unknown current Photo consumer.');
}

export function currentPhotoNative<Kind extends PhotoKind>(kind: Kind): Promise<PhotoCapture<Kind>>;
export function currentPhotoNative(kind: PhotoKind): Promise<PhotoCapture<PhotoKind>> {
  assert.ok(Object.hasOwn(definitions, kind), 'A declared current Photo consumer is required.');
  const existing = pending.get(kind);
  if (existing) return existing;
  const started = capture(kind);
  pending.set(kind, started);
  return started;
}

async function capture(kind: PhotoKind): Promise<PhotoCapture<PhotoKind>> {
  const definition = definitions[kind], inputBytes = await readFile(definition.input);
  const input: PhotoInputs[PhotoKind] = JSON.parse(inputBytes.toString('utf8'));
  const output = assertValidationOutputChild(path.join(validationOutputRoot(), 'photo-current-' + kind + '-' + randomUUID()));
  await mkdir(output);
  const report: PhotoReport = { schemaVersion: 1, kind, identity: profile.kind, inputSha256: hash(inputBytes),
    scope: profile.scope, inputs: [], sourceBindings: [], captures: [], historicalRecordingReused: false,
    nativeExecutionRecorded: false, phaseAcceptance: false, releaseAcceptance: false };
  try {
    assert.equal(profile.kind, 'same-workflow-current-native-photo');
    for (const expected of profile.inputs) {
      const actual = await describeFile(fileURLToPath(new URL(expected.filename, root)));
      assert.equal(actual.available, true, expected.filename); assert.equal(actual.bytes, expected.bytes, expected.filename);
      assert.equal(actual.sha256, expected.sha256, expected.filename); report.inputs.push({ role: expected.role, ...actual });
    }
    const build = await verifyNativeBuild();
    report.build = { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256,
      receipt: await describeFile(path.join(build.root, 'receipts/build-receipt.json')) };
    const manifest: { files: Array<{ path: string; sha256: string }> } = JSON.parse(await readFile(path.join(build.root, 'source-offer/jellyfin-source-manifest.json'), 'utf8'));
    for (const relativePath of profile.sourcePaths) {
      const expected = manifest.files.find(entry => entry.path === relativePath); assert.ok(expected, relativePath);
      const source = await describeFile(path.join(build.root, 'source', relativePath));
      assert.equal(source.sha256, expected.sha256, relativePath); report.sourceBindings.push({ relativePath, source });
    }
    const attribution: typeof import('./taglib-source/origins.json') = JSON.parse(await readFile(new URL('taglib-source/origins.json', root), 'utf8'));
    assert.equal(attribution.commit, 'b5ae84f2e84087bf160bb0471420200dd2b5d809');
    for (const source of attribution.sources) {
      const bytes = await readFile(new URL('taglib-source/' + source.relativePath, root));
      assert.equal(bytes.length, source.bytes); assert.equal(hash(bytes), source.sha256, source.relativePath);
    }
    assert.deepEqual(await readFile(new URL('taglib-source/COPYING', root)),
      await readFile(new URL('../../../../plugins/photo-metadata/resources/photo-tags-license.txt', root)));
    let first: NativePhoto<PhotoKind> | undefined;
    for (const label of ['native-first', 'native-repeat']) {
      const directory = path.join(output, label);
      const record = await recordOracle({ project: fileURLToPath(new URL(kind + '/Oracle.csproj', root)), output: directory,
        args: argumentsFor(kind, fileURLToPath(definition.input), definition), environment: { ...process.env, TZ: profile.timezone } });
      const filename = path.join(directory, 'native.json'), bytes = await readFile(filename), native: NativePhoto<PhotoKind> = JSON.parse(bytes.toString('utf8'));
      report.captures.push({ label, record, observation: await describeFile(filename) });
      assert.equal(record.passed, true); assert.equal(record.build.status, 0); assert.equal(record.process?.status, 0);
      assert.equal(record.outputs.find(entry => entry.filename === filename)?.sha256, hash(bytes));
      assert.equal(native.inputSha256, hash(inputBytes));
      const expectedNames = kind === 'edges' ? input : (kind === 'dto'
        ? [...fixtureRows(input, 'dtoCases'), ...fixtureRows(input, 'aspectCases')]
        : Array.isArray(input) ? fixtureRows(input) : fixtureRows(input, 'cases')).map(sample => sample.name);
      assert.deepEqual(fixtureRows(native, 'results').map(sample => sample.name ?? sample.source), expectedNames);
      if (kind === 'provider') assert.equal(fixtureArray(native, 'changes').length, 14);
      if (kind === 'provider' || kind === 'comment') assert.equal(fixtureString(native, 'localUtcOffset'), '08:00:00');
      for (const assembly of native.assemblies) {
        const actual = await describeFile(path.join(build.runtime, assembly.name + '.dll'));
        assert.equal(actual.available, true, assembly.name); assert.equal(assembly.sha256, actual.sha256, assembly.name);
      }
      if (kind === 'custom-lifecycle') {
        const sqlite = fixtureObject(native, 'sqlite');
        assert.equal(fixtureString(native, 'imageSha256'), hash(await readFile(poster)));
        const library = await describeFile(path.join(build.runtime, 'runtimes', fixtureString(sqlite, 'runtimeIdentifier'), 'native', path.basename(fixtureString(sqlite, 'filename'))));
        assert.equal(library.available, true); assert.equal(library.sha256, sqlite.sha256);
        assert.equal(sqlite.resolverObserved, true);
      }
      if (kind === 'dynamic-host') assert.ok(fixtureRows(native, 'results').every(sample => fixtureArray(sample, 'streams').every(Boolean)),
        'Every Native-owned dynamic response stream is disposed.');
      if (first) assert.deepEqual(businessProjection(kind, native), businessProjection(kind, first), 'Independent Native captures');
      else first = native;
    }
    const after = await verifyNativeBuild();
    assert.equal(after.identitySha256, build.identitySha256); assert.equal(after.runtimeEntriesSha256, build.runtimeEntriesSha256);
    report.nativeExecutionRecorded = true; report.independentNativeCapturesAgree = true;
    await mkdir(path.join(output, 'candidate'));
    return { native: requireFixture(first, 'first native Photo capture'), input, output, report };
  } catch (error) { report.error = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') }; throw error; }
  finally { await writeFile(path.join(output, 'capture-report.json'), json(report), { flag: 'wx' }); }
}

export async function recordPhotoCandidate(kind: PhotoKind, name: string, observation: unknown) {
  const { output } = await currentPhotoNative(kind);
  assert.equal(typeof name, 'string');
  const basename = (name.toLowerCase().replace(/[^a-z0-9-]+/gu, '-').slice(0, 80) || 'sample')
    + '-' + hash(Buffer.from(name)).slice(0, 12);
  await writeFile(path.join(output, 'candidate', basename + '.json'), json({ name, observation }), { flag: 'wx' });
}
