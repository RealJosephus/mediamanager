import { fixtureValue } from '../../../helpers/required-fixture.ts';



import type { ObservationVariants } from '../../../helpers/observation-variants.ts';
import { failureProperty } from '../../../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { verifyNativeBuild } from '../../../../tools/validation/native-build-inputs.ts';
import { compileOracle } from '../../../../tools/validation/oracle.ts';
import { describeFile } from '../../../../tools/validation/inventory.ts';
import { validationOutputRoot, assertValidationOutputChild } from '../../../../tools/validation/paths.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
export const fixtureRoot = new URL('./', import.meta.url);
export const inputFile = new URL('./input.json', import.meta.url);
export const inputBytes = await readFile(inputFile);
export const manifest: typeof import('./input.json') = JSON.parse(inputBytes.toString('utf8'));
export const hash = (bytes: undefined | null | string | Buffer<ArrayBuffer | SharedArrayBuffer> | Buffer<ArrayBuffer>) => createHash('sha256').update(bytes!).digest('hex');
assert.equal(manifest.timeZone, 'Asia/Taipei');
assert.equal(manifest.timeZoneOffsetMinutes, 480);
process.env.TZ = manifest.timeZone;
const initialTimeZoneControl = { requested: manifest.timeZone, effective: Intl.DateTimeFormat().resolvedOptions().timeZone,
  instant: manifest.timeZoneInstant, offsetMinutes: 0 - new Date(manifest.timeZoneInstant).getTimezoneOffset() };
const timeZoneControl: typeof initialTimeZoneControl & { [key: string]: unknown } = initialTimeZoneControl;
assert.equal(timeZoneControl.offsetMinutes, manifest.timeZoneOffsetMinutes);

export const assetUrl = (group: string, filename: undefined | string | Error) => new URL('assets/' + group + '/' + filename, fixtureRoot);
export async function assetBytes(group: string, entry: { storedPath: undefined | string | Error; bytes: number; sha256: string; compression: string | null; expandedBytes: number; path: undefined | string | Error; expandedSha256: string }) {
  const bytes = await readFile(assetUrl(group, entry.storedPath));
  assert.equal(bytes.length, entry.bytes, entry.storedPath);
  assert.equal(hash(bytes), entry.sha256, entry.storedPath);
  const expanded = entry.compression === 'gzip' ? gunzipSync(bytes) : bytes;
  assert.equal(expanded.length, entry.expandedBytes, entry.path);
  assert.equal(hash(expanded), entry.expandedSha256, entry.path);
  return expanded;
}

// Keep raw capture diagnostics while comparing metadata outcomes and filesystem effects.
export function functionalNative(groups: ArrayLike<unknown> | { [s: string]: unknown; }) {
  const metadata = ({ logs, ...row }: { [x: string]: unknown; coverError?: unknown; logs?: unknown; }) => ({ ...row, error: Boolean(row.error) });
  return Object.fromEntries(Object.entries(groups).map(([name, group]) => [name, name === 'resources' ? {
    ...(group as object), results: ((fixtureValue(group, "results") as unknown[]) as Array<{ message?: unknown }>).map(({ message, ...row }) => ({ ...row, error: Boolean(fixtureValue(row, "error")) })),
  } : {
    ...(group as object), readerResults: ((fixtureValue(group, "readerResults") as unknown[]) as Array<{ [x: string]: unknown; coverError?: unknown; logs?: unknown; }>).map(metadata), providerResults: ((fixtureValue(group, "providerResults") as unknown[]) as Array<{ [x: string]: unknown; coverError?: unknown; logs?: unknown; }>).map(metadata),
    epubResults: (fixtureValue(group, "epubResults") as Array<Record<string, unknown>>).map((row: { [x: string]: unknown; coverError?: unknown; logs?: unknown; }) => ({ ...metadata(row), coverError: Boolean(row.coverError) })),
    archiveResults: (fixtureValue(group, "archiveResults") as Array<Record<string, unknown>>).map((row) => ({ ...row,
      queries: ((fixtureValue(row, "queries") as unknown[]) as Array<{ error: unknown }>).map((query: { error: unknown }) => ({ ...query, error: Boolean(query.error) })),
    })),
  }] as const));
}

let pending;
export function captureCurrentNative() {
  return pending ??= capture();
}

async function capture() {
  const output = path.join(validationOutputRoot(), 'book-opf-current-' + randomUUID());
  assertValidationOutputChild(output);
  await mkdir(output);
  const initialReport = { schemaVersion: 1, inputSha256: hash(inputBytes), scope: manifest.scope, timeZoneControl,
    captures: [] as Array<{ label: string; record: unknown; observation: Awaited<ReturnType<typeof describeFile>> }>, sourceBindings: [] as Array<{ relativePath: string; source: unknown }>, componentEvidenceClosed: false, phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & {
    build?: { identitySha256: string; runtimeEntriesSha256: unknown; receipt: Awaited<ReturnType<typeof describeFile>> };
    independentNativeCapturesAgree?: boolean;
    error?: { name: unknown; message: unknown; stack: unknown; };
  } = initialReport;
  try {
    const build = await verifyNativeBuild();
    report.build = { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256,
      receipt: await describeFile(path.join(build.root, 'receipts/build-receipt.json')) };
    const sources = JSON.parse(await readFile(path.join(build.root, 'source-offer/jellyfin-source-manifest.json'), 'utf8'));
    for (const relative of manifest.sourcePaths) {
      const pinned = sources.files.find((entry: { path: string }) => entry.path === relative);
      assert.ok(pinned, 'The designated source offer must include ' + relative);
      const source = await describeFile(path.join(build.root, 'source', relative));
      assert.equal(source.sha256, pinned.sha256, relative);
      report.sourceBindings.push({ relativePath: relative, source });
    }
    for (const [name, group] of Object.entries(manifest.groups)) {
      assert.equal(new Set(group.assets.map(entry => entry.path)).size, group.assets.length);
      for (const entry of group.assets) await assetBytes(name, entry);
    }
    let first;
    const oracle = await compileOracle({ project: 'tests/metadata/fixtures/book-opf-current/Oracle.csproj',
      output: path.join(output, 'native-build') });
    for (const label of ['native-first', 'native-repeat']) {
      const directory = path.join(output, label);
      const record = await oracle.record({ output: directory,
        args: [fileURLToPath(inputFile), '{output}/assets', '{output}/native.json'] });
      const filename = path.join(directory, 'native.json'), bytes = await readFile(filename), native = JSON.parse(bytes.toString('utf8'));
      report.captures.push({ label, record, observation: await describeFile(filename) });
      assert.equal(record.passed, true);
      assert.equal(record.build.status, 0); assert.equal(record.process!.status, 0);
      assert.equal(record.outputs.find(entry => entry.filename === filename)?.sha256, hash(bytes));
      assert.equal(record.timezone, manifest.timeZone);
      assert.equal(native.actualExecution, true); assert.equal(native.inputSha256, hash(inputBytes));
      for (const key of ['requested', 'instant', 'offsetMinutes']) assert.equal(native.timeZoneControl[key], timeZoneControl[key], key);
      assert.deepEqual(Object.keys(native.groups), Object.keys(manifest.groups));
      assert.equal(native.assemblies.find((entry: { name: string }) => entry.name === 'jellyfin')?.sha256, record.jellyfinDll!.sha256);
      for (const assembly of native.assemblies) {
        const bound = await describeFile(path.join(build.runtime, assembly.name + '.dll'));
        assert.equal(bound.sha256, assembly.sha256, assembly.name);
      }
      for (const [name, group] of Object.entries(manifest.groups)) {
        const observed = native.groups[name];
        assert.deepEqual([...observed.assetFiles].sort((a, b) => a.path.localeCompare(b.path)), group.assets.map(entry => ({
          path: entry.path, bytes: entry.expandedBytes, sha256: entry.expandedSha256,
        })).sort((a, b) => a.path.localeCompare(b.path)), name + ': exact post-execution asset membership and bytes');
        if (name === 'resources') assert.deepEqual(observed.results.map((entry: { name: unknown }) => entry.name), (group.input as ObservationVariants<typeof group.input>).cases!.map((entry) => entry.name));
        else for (const [key, cases] of [['readerResults', 'readers'], ['providerResults', 'opf'], ['epubResults', 'epubs'], ['archiveResults', 'archives']] satisfies [unknown, unknown][])
          assert.deepEqual(observed[key].map((entry: { name: unknown }) => entry.name), (fixtureValue(group, "input", cases) as Array<Record<string, unknown>>).map((entry) => entry.name));
      }
      if (first) assert.deepEqual(functionalNative(native.groups), functionalNative(first.groups), 'Independent native captures');
      else first = native;
    }
    report.independentNativeCapturesAgree = true;
    await mkdir(path.join(output, 'candidate'));
    return { native: first, output, report };
  } catch (error) {
    report.error = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') };
    throw error;
  } finally {
    await writeFile(path.join(output, 'capture-report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  }
}

export async function recordCandidate(group: string, category: string, observation: { name: string ; result?: unknown; error?: null | { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; } | null; entries?: Array<{ FullName: string | null; Length: number; }>;  length?: null | number; sha?: null | string; changed?: boolean; statTrace?: Array<{ filename: string; file: boolean; ticks: null | string; }>; selected?: null | string; modifiedTicks?: null | string; coverError?: null | { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }; hasCover?: null | boolean; coverSha?: null | string; coverMime?: null | string; spool?: string[]; queries?: Array<{ key: unknown; found: boolean; sha: null | string; error: null | { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }; }>;  logs?: Array<{ name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }>; requestedModifiedTicks?: unknown }) {
  const { output } = await captureCurrentNative();
  assert.match(observation.name, /^[a-zA-Z0-9_.-]+$/u);
  const directory = path.join(output, 'candidate', group, category);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, observation.name + '.json'), JSON.stringify(observation, null, 2) + '\n', { flag: 'wx' });
}
