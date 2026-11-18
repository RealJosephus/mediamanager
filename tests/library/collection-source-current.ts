import { fixtureValue } from '../helpers/required-fixture.ts';


import type { BinaryLike } from 'node:crypto';
import type { LosslessJsonObject, LosslessJsonValue } from '../../src/core/json.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parseLosslessJson } from '../../src/core/json.js';
import { describeFile } from '../../tools/validation/inventory.ts';
import { verifyNativeBuild } from '../../tools/validation/native-build-inputs.ts';
import { compileOracle } from '../../tools/validation/oracle.ts';
import { assertValidationOutputChild, validationOutputRoot } from '../../tools/validation/paths.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];
const fixture = new URL('./fixtures/collection-source/', import.meta.url);
const inputFile = new URL('current/input.json', fixture);
const inputBytes = await readFile(inputFile);
export const input: typeof import('./fixtures/collection-source/current/input.json') = JSON.parse(inputBytes.toString('utf8'));
const sha = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const json = (value: unknown) => JSON.stringify(value, (_, entry) => typeof entry === 'bigint' ? JSON.rawJSON(String(entry)) : entry, 2) + '\n';

export function collectionSourceObservation(native: string | number | bigint | boolean | LosslessJsonValue[] | LosslessJsonObject | null) {
  return { roots: (native! as LosslessJsonObject & Record<string, unknown> | LosslessJsonValue[] & Record<string, unknown>).rootItems, boxes: (native! as LosslessJsonObject & Record<string, unknown> | LosslessJsonValue[] & Record<string, unknown>).boxes, rows: (native! as LosslessJsonObject & Record<string, unknown> | LosslessJsonValue[] & Record<string, unknown>).rows, ancestors: (native! as LosslessJsonObject & Record<string, unknown> | LosslessJsonValue[] & Record<string, unknown>).ancestors, links: (native! as LosslessJsonObject & Record<string, unknown> | LosslessJsonValue[] & Record<string, unknown>).links,
    pages: (fixtureValue(native!, "pages") as Array<Record<string, unknown>>).map((page) => ({ sample: page.sample, failed: Boolean(page.failure), rows: page.rows ?? null })) };
}

let pending;
export const currentCollectionSource = () => pending ??= capture();
async function capture() {
  const profile: typeof import('./fixtures/collection-source/current-profile.json') = JSON.parse(await readFile(new URL('current-profile.json', fixture), 'utf8'));
  const output = path.join(validationOutputRoot(), 'collection-source-current-' + randomUUID());
  assertValidationOutputChild(output); await mkdir(output);
  const initialReport = { schemaVersion: 1, scope: profile.scope, inputs: [] as Array<{ available: true; kind: "file"; bytes: number; sha256: string; filename: string; role: string; }>, sourceBindings: [] as Array<{ relativePath: string; source: unknown }>, captures: [] as Array<{ label: string; record: unknown; observation: Awaited<ReturnType<typeof describeFile>> }>,
    nativeExecutionRecorded: false, phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & {
    build?: { identitySha256: string; runtimeEntriesSha256: unknown; receipt: Awaited<ReturnType<typeof describeFile>> };
    comparison?: unknown;
    error?: { name: unknown; message: unknown; stack: unknown; };
  } = initialReport;
  try {
    for (const expected of profile.inputs) {
      const actual = await describeFile(fileURLToPath(new URL(expected.filename, fixture)));
      assert.equal(actual.available, true, expected.filename); assert.equal(actual.bytes, expected.bytes, expected.filename);
      assert.equal(actual.sha256, expected.sha256, expected.filename); report.inputs.push({ role: expected.role, ...actual });
    }
    const build = await verifyNativeBuild();
    report.build = { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256,
      receipt: await describeFile(path.join(build.root, 'receipts/build-receipt.json')) };
    const manifest = JSON.parse(await readFile(path.join(build.root, 'source-offer/jellyfin-source-manifest.json'), 'utf8'));
    for (const relative of profile.sourcePaths) {
      const expected = manifest.files.find((entry: { path: string }) => entry.path === relative); assert.ok(expected, relative);
      const source = await describeFile(path.join(build.root, 'source', relative));
      assert.equal(source.sha256, expected.sha256, relative); report.sourceBindings.push({ relativePath: relative, source });
    }
    const observations = [];
    const oracle = await compileOracle({ project: fileURLToPath(new URL('current/Oracle.csproj', fixture)),
      output: path.join(output, 'native-build') });
    for (const label of ['initial', 'repeat']) {
      const directory = path.join(output, label);
      const record = await oracle.record({ output: directory,
        args: ['{output}', fileURLToPath(inputFile), '{output}/native.json'] });
      const filename = path.join(directory, 'native.json'), bytes = await readFile(filename);
      const native = parseLosslessJson(bytes.toString('utf8')) as string | number | bigint | boolean | LosslessJsonValue[] | LosslessJsonObject | null;
      report.captures.push({ label, record, observation: await describeFile(filename) });
      assert.equal(record.passed, true); assert.equal(record.build.status, 0); assert.equal(record.process!.status, 0);
      assert.equal(record.outputs.find(entry => entry.filename === filename)?.sha256, sha(bytes));
      assert.equal((native! as LosslessJsonObject & Record<string, unknown> | LosslessJsonValue[] & Record<string, unknown>).inputSha256, sha(inputBytes));
      const emptyGuid = '00000000-0000-0000-0000-000000000000';
      assert.equal((fixtureValue(native!, "emptyAnchorInput") as LosslessJsonObject & Record<string, unknown> | LosslessJsonValue[] & Record<string, unknown>).requestedId, emptyGuid);
      assert.equal((fixtureValue(native!, "emptyAnchorInput") as LosslessJsonObject & Record<string, unknown> | LosslessJsonValue[] & Record<string, unknown>).persistedId, emptyGuid);
      assert.equal((fixtureValue(native!, "emptyAnchorInput") as LosslessJsonObject & Record<string, unknown> | LosslessJsonValue[] & Record<string, unknown>).emptyAnchorRowsUpdated, 1);
      assert.equal((fixtureValue(native!, "rows") as Array<Record<string, unknown>>).find((row) => row.Name === 'Empty anchor')?.Id, emptyGuid);
      for (const flag of ['actualLibraryManager', 'actualFolderChildren', 'actualRepository', 'actualSqlite']) assert.equal(fixtureValue(native, flag), true, flag);
      assert.deepEqual((fixtureValue(native!, "pages") as Array<Record<string, unknown>>).map((page) => page.sample), input.Queries);
      for (const assembly of (fixtureValue(native!, "assemblies") as unknown[])) {
        const actual = await describeFile((fixtureValue(assembly, "filename") as string));
        assert.equal(actual.available, true); assert.equal(actual.sha256, fixtureValue(assembly, "sha256"), (assembly as { filename: undefined | string | Error }).filename);
      }
      for (const name of ['Emby.Server.Implementations', 'Jellyfin.Server.Implementations', 'MediaBrowser.Controller', 'Jellyfin.Database.Implementations']) {
        const assembly = (fixtureValue(native!, "assemblies") as Array<Record<string, unknown>>).find((entry) => entry.name === name); assert.ok(assembly, name);
        assert.equal(assembly.sha256, (await describeFile(path.join(build.runtime, name + '.dll'))).sha256, name);
      }
      const sqlite = (native! as LosslessJsonObject & Record<string, unknown> | LosslessJsonValue[] & Record<string, unknown>).sqliteRuntime;
      const actual = await describeFile((fixtureValue(sqlite, "filename") as string));
      const supplied = await describeFile(path.join(build.runtime, 'runtimes', (fixtureValue(sqlite, "runtimeIdentifier") as string), 'native', ((sqlite as Record<string, unknown>).name as string)));
      assert.equal(actual.available, true); assert.equal(supplied.available, true);
      assert.equal(actual.sha256, (sqlite as Record<string, unknown>).sha256); assert.equal(supplied.sha256, (sqlite as Record<string, unknown>).sha256);
      observations.push(native);
    }
    const initial = collectionSourceObservation(observations[0]), repeat = collectionSourceObservation(observations[1]);
    // Keep the complete column/value/relationship/order comparison and retain
    // both inputs. TAP only needs a small failure summary, not megabytes of rows.
    const comparisonFiles: Array<Awaited<ReturnType<typeof describeFile>>> = [];
    for (const [label, observation] of [['initial', initial], ['repeat', repeat]] satisfies [unknown, unknown][]) {
      const filename = path.join(output, label + '-comparison.json');
      await writeFile(filename, json(observation), { flag: 'wx' }); comparisonFiles.push(await describeFile(filename));
    }
    const comparison = { passed: isDeepStrictEqual(repeat, initial), files: comparisonFiles,
      differingSections: Object.keys(initial).filter(section => !isDeepStrictEqual(fixtureValue(repeat, section), initial[section as keyof typeof initial])) };
    await writeFile(path.join(output, 'comparison.json'), json(comparison), { flag: 'wx' });
    report.comparison = comparison;
    assert.equal(comparison.passed, true, `Complete current collection source observations differ in ${comparison.differingSections.join(', ')}; see ${path.join(output, 'comparison.json')}.`);
    report.nativeExecutionRecorded = true;
    await mkdir(path.join(output, 'candidate'));
    return { native: observations[0], repeat: observations[1], output, report };
  } catch (error) { report.error = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') }; throw error; }
  finally { await writeFile(path.join(output, 'capture-report.json'), json(report), { flag: 'wx' }); }
}

export async function recordCollectionCandidate(name: string, value: { before?: unknown; pages: unknown; maximumRows?: number }) {
  assert.match(name, /^[a-zA-Z0-9_.-]+$/u);
  const { output } = await currentCollectionSource();
  await writeFile(path.join(output, 'candidate', name + '.json'), json(value), { flag: 'wx' });
}
