import { fixtureString, requireFixture } from '../helpers/required-fixture.ts';

import { failureProperty } from '../../src/core/operation-failure.js';
import type { BinaryLike } from 'node:crypto';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { BookArchiveService } from '../../src/storage/archive-reader.js';
import { IdentityAccessMap } from '../../src/storage/identity-mapping.js';
import { validationOutputRoot, assertValidationOutputChild } from '../../tools/validation/paths.ts';
import { readSourceMembers } from './fixtures/archive-codec-current/source-reader.mts';

const root = new URL('./fixtures/archive-codec-current/', import.meta.url);
const profile: typeof import('./fixtures/archive-codec-current/current-profile.json') = JSON.parse(await readFile(new URL('current-profile.json', root), 'utf8'));
const offer: typeof import('./fixtures/archive-codec-current/source-offer.json') = JSON.parse(await readFile(new URL('source-offer.json', root), 'utf8'));
const vectors: typeof import('./fixtures/archive-codec-current/functional-cases.json') = JSON.parse(await readFile(new URL('functional-cases.json', root), 'utf8'));
const hash = (data: BinaryLike) => createHash('sha256').update(data).digest('hex');
const sourceMap = new Map(), sourceBytes = new Map();
let output: string;
let licenses: typeof import('../../src/storage/resources/archive-codec-licenses-provenance.json');
let rar4: typeof import('../../src/storage/resources/archive-codec-rar4.provenance.json');
let rar5: typeof import('../../src/storage/resources/archive-codec-rar5-provenance.json');
let builder: typeof import('./fixtures/archive-codec-current/sources/patched-libarchive/archive-codec-sources-initial.json');
interface FunctionalCase {
  name: string;
  inputSha256: string;
  originalSelectedKey: string;
  nativeOrdinal: number;
  selected: { key: string | null; bytes: number; sha256: string } | null;
  spoolEmptyAfterClose: boolean;
  error?: { name: unknown; message: unknown };
}
const initialReport = { schemaVersion: 1, scope: profile.scope, sourceIntegrityVerified: false,
  licenseSlicesVerified: false, bridgeAndPatchesVerified: false, buildReceiptVerified: false,
  functionalConsumersVerified: false, newCodecBuildExecuted: false,
  historicalLinkMapReplayed: false, phaseAcceptance: false, releaseAcceptance: false,
  packageInputs: [] as Array<{ filename: string; sha256: string; bytes: number; role: string; }>, originalSources: [] as Array<{ originalFilename: string; kind: string; archive: string | undefined; member: string | undefined; filename: string | undefined; bytes: unknown; sha256: ReturnType<typeof hash> }>, functionalCases: [] as FunctionalCase[] };
const report: typeof initialReport & {
  sourceFilesVerified?: boolean;
  sourceError?: { name: unknown; message: unknown; stack: unknown; };
  licenseSections?: number;
  mediaReads?: { opened: number; closed: number; };
  spoolEmptyAfterServiceClose?: boolean;
} = initialReport;

async function checkedFile(entry: { filename?: string; path?: string; bytes: number; sha256: string }) {
  const filename = entry.filename ?? entry.path;
  const data = await readFile(new URL(filename!, root));
  assert.equal(data.length, entry.bytes, filename);
  assert.equal(hash(data), entry.sha256, filename);
  return data;
}

before(async () => {
  output = path.join(validationOutputRoot(), 'archive-codec-current-' + randomUUID());
  assertValidationOutputChild(output); await mkdir(output, { recursive: true });
  try {
    for (const entry of profile.inputs) {
      await checkedFile(entry);
      report.packageInputs.push(entry);
    }
    const history = new Map();
    for (const entry of offer.historicalManifests) history.set(entry.name, JSON.parse((await checkedFile(entry)).toString('utf8')));
    licenses = history.get('licenses'); rar4 = history.get('rar4'); rar5 = history.get('rar5'); builder = history.get('builder');
    for (const source of offer.sources) {
      assert.ok(!sourceMap.has(source.originalFilename), source.originalFilename);
      sourceMap.set(source.originalFilename, source);
    }
    assert.equal(offer.sourceRecoveryComplete, true);
    assert.deepEqual(offer.unresolvedSources, []);
    for (const archive of offer.archives) {
      const wanted = offer.sources.filter(entry => entry.kind === 'archive-member' && entry.archive === archive.id);
      const members = await readSourceMembers(fileURLToPath(new URL(archive.filename, root)), wanted);
      for (const source of wanted) sourceBytes.set(source.originalFilename,
        requireFixture(members.get(fixtureString(source, 'member')), source.originalFilename));
    }
    for (const source of offer.sources) {
      assert.equal(source.recovered, true, source.originalFilename);
      const data = source.kind === 'file' ? await checkedFile(source) : sourceBytes.get(source.originalFilename);
      assert.ok(data, source.originalFilename);
      assert.equal(data.length, source.bytes, source.originalFilename);
      assert.equal(hash(data), source.sha256, source.originalFilename);
      sourceBytes.set(source.originalFilename, data);
      report.originalSources.push({ originalFilename: source.originalFilename, kind: source.kind,
        archive: source.archive, member: source.member, filename: source.filename, bytes: data.length, sha256: hash(data) });
    }
    report.sourceFilesVerified = true;
  } catch (error) {
    report.sourceError = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') };
    throw error;
  }
}, { timeout: 720000 });

after(async () => {
  if (output) await writeFile(path.join(output, 'package-report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
});

test('current codec package retains exact payloads, complete upstream archives and every original source identity', () => {
  assert.equal(report.sourceFilesVerified, true);
  assert.equal(offer.newCodecBuildExecuted, false);
  assert.equal(offer.historicalLinkMapReplayed, false);
  for (const original of builder.sourceArchives) {
    const restored = offer.archives.find(entry => entry.id === original.name);
    assert.ok(restored, original.name);
    assert.equal(restored.sha256, original.sha256, original.name);
    assert.equal(restored.bytes, original.bytes, original.name);
    assert.equal(restored.url, original.url, original.name);
  }
  const emscripten = offer.archives.find(entry => entry.id === 'emscripten');
  assert.equal(emscripten!.commit, 'ce6d2aad8bbf1e508e5a6d112f986617198bdc0d');
  assert.equal(emscripten!.originalToolchainCommitKnown, false);
  const prefix = 'D:/mediamanager-validation/20261016-book-stage/';
  const required: Array<{ filename: string; bytes: number; sha256: string }> = licenses.sourceFiles.filter((entry) => entry.filename.startsWith(prefix + 'archive-build-1/')
    && builder.sourceArchives.some((archive) => entry.filename.includes('/' + archive.directory + '/'))
    || entry.filename.startsWith(prefix + 'archive-toolchain-2/emscripten/') && !entry.filename.endsWith('.a'));
  required.push(...licenses.sharpCompressSourceReferences.map((entry) => ({ ...entry, filename: entry.path })),
    ...licenses.finalCodecBuild.runtimeObjects.map((entry) => entry.source), ...licenses.finalCodecBuild.linkedXzSources.map((entry) => entry.source),
    ...licenses.finalCodecBuild.modifiedLibarchiveSources,
    ...rar4.requiredInputs.filter(entry => entry.path.startsWith(prefix + 'inputs/comic-rar-paths-2/')
      && entry.path.endsWith('.cs')).map(entry => ({ ...entry, filename: entry.path })));
  for (const entry of required) {
    const restored = sourceMap.get(entry.filename);
    assert.ok(restored, entry.filename);
    assert.equal(restored.sha256, entry.sha256, entry.filename);
    assert.equal(restored.bytes, entry.bytes, entry.filename);
  }
  for (const artifact of licenses.outputs) {
    assert.ok(profile.inputs.some(entry => entry.sha256 === artifact.sha256 && entry.bytes === artifact.bytes), artifact.filename);
  }
  report.sourceIntegrityVerified = true;
});

test('all original license texts and every distributed notice slice consume independently recovered complete source bytes', async () => {
  const bundle = await readFile(new URL('../../../../src/storage/resources/archive-codec-licenses.txt', root));
  assert.equal(licenses.sections.length, offer.sectionCount);
  assert.deepEqual([...new Set(licenses.sections.flatMap((section) => section.origins.map((origin) => origin.filename)))].sort(), offer.sectionOriginals);
  for (const section of licenses.sections) {
    const copied = bundle.subarray(section.bundle.offset, section.bundle.offset + section.bundle.bytes);
    assert.equal(copied.length, section.bundle.bytes, section.id);
    assert.equal(hash(copied), section.bundle.sha256, section.id);
    assert.ok(section.origins.length > 0, section.id);
    for (const origin of section.origins) {
      const source = sourceBytes.get(origin.filename);
      assert.ok(source, origin.filename);
      const original = source.subarray(origin.offset, origin.offset + origin.bytes);
      assert.equal(original.length, origin.bytes, origin.filename);
      assert.equal(hash(original), origin.sha256, origin.filename);
      assert.deepEqual(copied, original, section.id);
    }
  }
  const sharp = licenses.sections.find((section) => section.component === 'sharpcompress');
  assert.deepEqual(await readFile(new URL('../../../../src/storage/resources/SharpCompress.LICENSE.txt', root)),
    sourceBytes.get(sharp!.origins[0].filename));
  report.licenseSlicesVerified = true;
  report.licenseSections = licenses.sections.length;
});

test('current bridge and patches bind both complete modified RAR sources and the retained runtime source attribution', async () => {
  const patched = licenses.finalCodecBuild.modifiedLibarchiveSources;
  const rar4Published = patched.find((entry) => entry.sha256 === rar4.sourceAfter.sha256 && entry.bytes === rar4.sourceAfter.bytes);
  assert.ok(rar4Published, 'The complete published RAR4 source retains the recorded patched bytes');
  assert.equal(sourceMap.get(rar4Published.filename).sha256, rar4.sourceAfter.sha256);
  for (const source of patched) {
    const restored = sourceMap.get(source.filename);
    assert.ok(restored?.derivedFrom, source.filename);
    assert.equal(restored.sha256, source.sha256, source.filename);
    assert.equal(restored.derivedFrom.archive, 'libarchive');
    await checkedFile(restored.derivedFrom.patch);
    assert.ok(builder.patches.some((entry) => entry.patchedSha256 === source.sha256
      && entry.originalSha256 === restored.derivedFrom.sha256));
  }
  const rar5Source = patched.find((entry) => entry.filename.endsWith('rar5.c'));
  const originalRar5 = rar5.files.find((entry) => entry.filename.endsWith('.c'));
  assert.equal(rar5Source!.sha256, originalRar5!.sha256);
  assert.equal(rar5Source!.bytes, originalRar5!.bytes);
  assert.deepEqual([...new Set(licenses.finalCodecBuild.runtimeObjects.map((entry) => entry.source.filename))].sort(), offer.runtimeSourceOriginals);
  for (const source of licenses.finalCodecBuild.runtimeObjects.map((entry) => entry.source))
    assert.equal(hash(sourceBytes.get(source.filename)), source.sha256, source.filename);
  assert.equal(hash(await readFile(new URL('../../../../src/storage/resources/archive-codec.c', root))), builder.bridge.sha256);
  report.bridgeAndPatchesVerified = true;
});

test('the rebuilt codec payloads match the receipt and current RAR5 inputs', async () => {
  const build = JSON.parse((await checkedFile(offer.buildRecord)).toString('utf8'));
  assert.equal(build.mode, 'build');
  assert.equal(build.status, 'succeeded');
  assert.equal(build.inputsUnchanged, true);
  assert.equal(build.linkMap.licensedRuntimeObjects, licenses.finalCodecBuild.runtimeObjects.length);
  assert.deepEqual(build.runtime.map((entry: { path: string }) => path.posix.basename(entry.path)),
    ['archive-codec.mjs', 'archive-codec.wasm']);
  const manifest = JSON.parse((await checkedFile(build.sourceManifest)).toString('utf8'));
  assert.deepEqual(manifest.sourceArchives, builder.sourceArchives);
  for (const entry of [build.driver, build.rar5Source, ...build.runtime]) await checkedFile(entry);
  const rar5Patch = manifest.patches.find((entry: { member: string }) => entry.member.endsWith('/archive_read_support_format_rar5.c'));
  assert.equal(rar5Patch.originalSha256, rar5.source.originalSourceSha256);
  assert.equal(rar5Patch.patchedSha256, build.rar5Source.sha256);
  const manifestUrl = new URL(build.sourceManifest.path, root);
  for (const input of manifest.files) {
    const data = await readFile(new URL(input.filename, manifestUrl));
    assert.equal(data.length, input.bytes, input.filename);
    assert.equal(hash(data), input.sha256, input.filename);
  }
  report.buildReceiptVerified = true;
});

test('the published codec decodes original RAR4, RAR5 and LZMA2 selected images through the actual Book archive consumer', async t => {
  const directory = assertValidationOutputChild(await mkdtemp(path.join(output, 'consumer-')));
  const spoolPath = path.join(directory, 'spool'), identityMap = new IdentityAccessMap();
  const locations = new Map<string, string>(); let opened = 0, closed = 0;
  const service = new BookArchiveService({ identityMap, spoolPath, vfs: { async openRead(access, { signal } = {}) {
    opened++;
    const stream = createReadStream(locations.get(access)!, { signal, highWaterMark: 32768 }); let released = false;
    return { stream, async close() { if (!released) { released = true; closed++; stream.destroy(); } } };
  } } });
  try {
    const originalVectors = JSON.parse((await checkedFile(vectors.vectorSource)).toString('utf8'));
    for (const sample of vectors.cases) await t.test(sample.name, async () => {
      const bytes = await checkedFile(sample);
      assert.equal(createHash('sha1').update(Buffer.from('blob ' + bytes.length + '\0')).update(bytes).digest('hex'), sample.gitBlobSha1);
      const vector = originalVectors.covers.find((entry: { name: string }) => entry.name === sample.vectorName);
      assert.ok(vector?.hasImage, sample.name);
      assert.equal(sample.selectedEntry.sha256, vector.sha256);
      assert.equal(sample.selectedEntry.bytes, vector.bytes);
      const nativeOrdinal = vector.entries.findIndex((entry: { key: string }) => entry.key === sample.selectedEntry.key);
      assert.ok(nativeOrdinal >= 0, 'The retained native catalog identifies the original selected raw entry');
      const access = '/' + sample.name;
      identityMap.bind(sample.name, access); locations.set(access, fileURLToPath(new URL(sample.filename, root)));
      let archive: Awaited<ReturnType<typeof service.openArchive>> | undefined;
      const initialObservation = { name: sample.name, inputSha256: hash(bytes), originalSelectedKey: sample.selectedEntry.key,
        nativeOrdinal, selected: null as { key: string | null; bytes: number; sha256: string; } | null, spoolEmptyAfterClose: false };
      const observation: typeof initialObservation & { error?: { name: unknown; message: unknown; } } = initialObservation;
      report.functionalCases.push(observation);
      try {
        archive = await service.openArchive({ Id: sample.name, Path: 'Z:\\CodecSources\\' + sample.name + '.cbr' });
        const listed = archive.entries[nativeOrdinal];
        assert.ok(listed, 'The original selected raw entry remains present');
        const entry = archive.findEntry(listed.key);
        assert.ok(entry, 'The original selected entry remains available by its current directory key');
        const fields = ({ key, size, isDirectory }: import('../../src/storage/archive-contracts.js').ArchiveEntry) => ({ key, size, isDirectory });
        assert.deepEqual(fields(entry), fields(listed));
        const result = await archive.read(entry);
        observation.selected = { key: entry.key, bytes: result.length, sha256: hash(result) };
        assert.deepEqual({ bytes: result.length, sha256: hash(result) }, { bytes: sample.selectedEntry.bytes, sha256: sample.selectedEntry.sha256 });
      } catch (error) {
        observation.error = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message') };
        throw error;
      } finally {
        await archive?.close();
        assert.deepEqual(await readdir(spoolPath), []);
        observation.spoolEmptyAfterClose = true;
      }
    });
    assert.ok(report.functionalCases.length === vectors.cases.length && report.functionalCases.every(entry => entry.selected && !entry.error));
    report.functionalConsumersVerified = true;
  } finally {
    try {
      await service.close();
      assert.equal(opened, closed, 'All original-media leases are released');
      report.mediaReads = { opened, closed };
      report.spoolEmptyAfterServiceClose = (await readdir(spoolPath)).length === 0;
      assert.equal(report.spoolEmptyAfterServiceClose, true);
    } finally {
      assertValidationOutputChild(directory); await rm(directory, { recursive: true });
    }
  }
});
