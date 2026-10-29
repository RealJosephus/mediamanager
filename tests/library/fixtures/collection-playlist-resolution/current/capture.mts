import { fixtureValue } from '../../../../helpers/required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../../../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLosslessJson } from '../../../../../src/core/json.js';
import { newNativeItemEntity } from '../../../../../src/library/native-item-entity.js';
import { StorageError } from '../../../../../src/storage/errors.js';
import { verifyNativeBuild } from '../../../../../tools/validation/native-build-inputs.ts';
import { describeFile } from '../../../../../tools/validation/inventory.ts';
import { recordOracle } from '../../../../../tools/validation/oracle.ts';
import { validationOutputRoot, assertValidationOutputChild } from '../../../../../tools/validation/paths.ts';
import { parentId, created, modified, type CollectionResolutionContext } from '../../../collection-playlist-runtime-fixture.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
const fixtureRoot = new URL('../', import.meta.url);
const inputFile = new URL('./input.json', import.meta.url);
const inputBytes = await readFile(inputFile);
export const input: typeof import('./input.json') = JSON.parse(inputBytes.toString('utf8'));
export const profile: typeof import('../current-profile.json') = JSON.parse(await readFile(new URL('../current-profile.json', import.meta.url), 'utf8'));
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const ordinal = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
const neutralFile = Buffer.from('neutral fixture file');

export function expectedMediaTree(sample: Pick<(typeof input)[number], 'directories' | 'files'>) {
  const entries = new Map<string, string>();
  const add = (relative: string, kind: string) => {
    const parts = relative.split('/');
    for (let index = 1; index < parts.length; index++) entries.set(parts.slice(0, index).join('/'), 'directory');
    entries.set(relative, kind);
  };
  for (const relative of sample.directories ?? []) add(relative, 'directory');
  for (const relative of sample.files ?? []) add(relative, 'file');
  return [...entries].sort(([left], [right]) => ordinal(left, right)).map(([relative, kind]) => ({
    path: relative, kind, bytes: kind === 'file' ? neutralFile.length : null,
    sha256: kind === 'file' ? hash(neutralFile) : null,
  }));
}

export async function mediaTree(sampleRoot: string) {
  const root = path.join(sampleRoot, 'media'), entries: Array<{ path: string; kind: string; bytes: null | number; sha256: null | string }> = [] as Array<{ path: string; kind: string; bytes: number | null; sha256: string | null; }>;
  async function walk(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name), relative = path.relative(root, filename).split(path.sep).join('/');
      assert.ok(entry.isFile() || entry.isDirectory(), 'The neutral filesystem must contain ordinary files and directories.');
      const bytes = entry.isFile() ? await readFile(filename) : null;
      entries.push({ path: relative, kind: entry.isFile() ? 'file' : 'directory',
        bytes: bytes?.length ?? null, sha256: bytes == null ? null : hash(bytes) });
      if (entry.isDirectory()) await walk(filename);
    }
  }
  await walk(root);
  return entries.sort((left, right) => ordinal(left.path, right.path));
}

// Node observes the same real neutral files as Native. Only IDs, timestamp
// inputs and virtual path reversal are controlled by the component fixture.
export async function currentSampleContext(sample: (typeof input)[number], sampleRoot: string):
  Promise<CollectionResolutionContext> {
  const media = path.join(sampleRoot, 'media');
  const candidateFor = async (filename: string) => {
    const info = await lstat(filename, { bigint: true });
    assert.ok(info.isFile() || info.isDirectory(), sample.name + ': ordinary neutral entry');
    return { identityPath: filename, accessPath: '/fixture/collection-resolver/' + sample.name + '/'
      + path.relative(media, filename).split(path.sep).join('/'),
    entry: { name: path.basename(filename), kind: info.isDirectory() ? 'directory' as const : 'file' as const,
      size: info.isFile() ? info.size : null, created, modified } };
  };
  const target = await candidateFor(path.join(media, ...sample.target!.split('/')));
  if (sample.trailingSeparator) target.identityPath += path.sep;
  if (sample.enumerationError) target.identityPath = path.join(media, 'absent-native-directory');
  const parent = newNativeItemEntity(sample.parentKind === 'PlaylistsFolder'
    ? 'Emby.Server.Implementations.Playlists.PlaylistsFolder' : 'MediaBrowser.Controller.Entities.Folder');
  Object.assign(parent, { Id: parentId, Name: 'Physical root', Path: media });
  return { parent, candidate: target, candidates: [target], available: [target], collectionContext: { collectionType: sample.collectionType ?? null }, deletionSafe: true,
    peekDirectory: async () => {
      try {
        const entries = await readdir(target.identityPath);
        return { listing: { deletionSafe: true },
          candidates: await Promise.all(entries.map(name => candidateFor(path.join(target.identityPath, name)))) };
      } catch (error) {
        if (failureProperty(error, 'code') === 'ENOENT' || failureProperty(error, 'code') === 'ENOTDIR') throw new StorageError(
          failureProperty(error, 'code') === 'ENOENT' ? 'not-found' : 'not-directory', 'The neutral directory is unavailable.', { cause: error });
        throw error;
      }
    } };
}

let pending;
export function captureCurrentNative() { return pending ??= capture(); }

async function capture() {
  const output = path.join(validationOutputRoot(), 'collection-playlist-current-' + randomUUID());
  assertValidationOutputChild(output);
  await mkdir(output);
  const initialReport = { schemaVersion: 1, scope: profile.scope, inputSha256: hash(inputBytes), inputs: [] as Array<{ available: true; kind: "file"; bytes: number; sha256: string; filename: string; role: string; }>, sourceBindings: [] as Array<{ relativePath: string; source: unknown }>,
    nativeExecutionRecorded: false, phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & {
    build?: { identitySha256: string; runtimeEntriesSha256: unknown; receipt: Awaited<ReturnType<typeof describeFile>> };
    capture?: { record: unknown; observation: Awaited<ReturnType<typeof describeFile>> };
    error?: { name: unknown; message: unknown; stack: unknown; };
  } = initialReport;
  try {
    for (const expected of profile.inputs) {
      const actual = await describeFile(fileURLToPath(new URL(expected.filename, fixtureRoot)));
      assert.equal(actual.available, true, expected.filename);
      assert.equal(actual.bytes, expected.bytes, expected.filename);
      assert.equal(actual.sha256, expected.sha256, expected.filename);
      report.inputs.push({ role: expected.role, ...actual });
    }
    const build = await verifyNativeBuild();
    report.build = { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256,
      receipt: await describeFile(path.join(build.root, 'receipts/build-receipt.json')) };
    const sources = JSON.parse(await readFile(path.join(build.root, 'source-offer/jellyfin-source-manifest.json'), 'utf8'));
    for (const relative of profile.sourcePaths) {
      const pinned = sources.files.find((entry: { path: string }) => entry.path === relative);
      assert.ok(pinned, 'The designated source offer must include ' + relative);
      const source = await describeFile(path.join(build.root, 'source', relative));
      assert.equal(source.sha256, pinned.sha256, relative);
      report.sourceBindings.push({ relativePath: relative, source });
    }
    const directory = path.join(output, 'native');
    const record = await recordOracle({ project: 'tests/library/fixtures/collection-playlist-resolution/current/Oracle.csproj',
      output: directory, args: [fileURLToPath(inputFile), '{output}/native.json', '{output}/state'] });
    const filename = path.join(directory, 'native.json'), bytes = await readFile(filename);
    const native = parseLosslessJson(bytes.toString('utf8')) as { actualExecution: boolean; inputSha256: string; assemblies: Array<{ name: unknown; sha256: unknown }>; nativeSqlite: { runtimeIdentifier: string; name: string; sha256: unknown; resolverObserved: boolean }; results: Array<{ name: unknown; }> };
    report.capture = { record, observation: await describeFile(filename) };
    assert.equal(record.passed, true); assert.equal(record.build.status, 0); assert.equal(record.process!.status, 0);
    assert.equal(record.outputs.find(entry => entry.filename === filename)?.sha256, hash(bytes));
    assert.equal(native!.actualExecution, true); assert.equal(native!.inputSha256, hash(inputBytes));
    for (const assembly of native!.assemblies) {
      const bound = await describeFile(path.join(build.runtime, assembly.name + '.dll'));
      assert.equal(bound.available, true, (assembly.name as string | Error | undefined));
      assert.equal(bound.sha256, assembly.sha256, (assembly.name as string | Error | undefined));
    }
    const sqlite = await describeFile(path.join(build.runtime, 'runtimes', native!.nativeSqlite.runtimeIdentifier,
      'native', native!.nativeSqlite.name));
    assert.equal(sqlite.available, true); assert.equal(sqlite.sha256, native!.nativeSqlite.sha256);
    assert.equal(native!.nativeSqlite.resolverObserved, true);
    assert.deepEqual(native!.results.map((result) => result.name), input.map(sample => sample.name));
    for (const [index, sample] of input.entries()) {
      const result = native!.results[index];
      assert.deepEqual(fixtureValue(result, "filesBefore"), expectedMediaTree(sample), sample.name + ': neutral Native filesystem');
      assert.deepEqual(fixtureValue(result, "filesAfter"), fixtureValue(result, "filesBefore"), sample.name + ': Native leaves media unchanged');
    }
    report.nativeExecutionRecorded = true;
    await mkdir(path.join(output, 'candidate'));
    return { native, output, stateRoot: path.join(directory, 'state'), report };
  } catch (error) {
    report.error = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') };
    throw error;
  } finally {
    await writeFile(path.join(output, 'capture-report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  }
}

export async function recordCandidate(stage: string, observation: { name: string ; selectedType?: string; createdTypes?: string[]; result?: unknown;  unclaimedPaths?: string[]; diagnostics?: Array<{ code: string; name: unknown; message: unknown; }>; progress?: Array<string | number | import('../../../../../src/library/native-item-entity-contracts.js').NativeItemEntity>; completedWithCancelledToken?: boolean;  resolved?: unknown; filesBefore?: Array<{ path: string; kind: string; bytes: null | number; sha256: null | string; }>; filesAfter?: Array<{ path: string; kind: string; bytes: null | number; sha256: null | string; }>; stored?: unknown; lookup?: unknown }) {
  const { output } = await captureCurrentNative();
  assert.match(stage, /^[a-zA-Z0-9_.-]+$/u);
  assert.match(observation.name, /^[a-zA-Z0-9_.-]+$/u);
  const directory = path.join(output, 'candidate', stage);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, observation.name + '.json'), JSON.stringify(observation,
    (_, value) => typeof value === 'bigint' ? JSON.rawJSON(value.toString()) : value, 2) + '\n', { flag: 'wx' });
}
