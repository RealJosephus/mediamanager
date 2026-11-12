import type { BinaryLike } from 'node:crypto';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeFile } from '../../../../tools/validation/inventory.ts';
import { verifyNativeBuild } from '../../../../tools/validation/native-build-inputs.ts';
import { recordOracle } from '../../../../tools/validation/oracle.ts';
import { assertValidationOutputChild, validationOutputRoot } from '../../../../tools/validation/paths.ts';

export const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
export const json = (value: unknown) => JSON.stringify(value, (_, entry) => typeof entry === 'bigint' ? entry.toString() : entry, 2) + '\n';
const root = new URL('./', import.meta.url);
export const picture = await readFile(new URL('../../../images/fixtures/processor/single.png', root));
export const previousPicture = await readFile(new URL('../../../images/fixtures/http/backdrop.jpg', root));
export const input: typeof import('./input.json') = JSON.parse(await readFile(new URL('./input.json', root), 'utf8'));
const sources = [
  'MediaBrowser.Providers/Manager/ProviderManager.cs', 'MediaBrowser.Providers/Manager/ImageSaver.cs',
  'MediaBrowser.Controller/Entities/BaseItem.cs', 'MediaBrowser.Controller/Entities/Movies/Movie.cs',
  'Emby.Server.Implementations/ServerApplicationPaths.cs', 'Emby.Server.Implementations/ApplicationHost.cs',
  'Emby.Server.Implementations/Configuration/ServerConfigurationManager.cs',
  'Emby.Server.Implementations/IO/ManagedFileSystem.cs', 'Emby.Server.Implementations/Serialization/MyXmlSerializer.cs',
  'Jellyfin.Server.Implementations/Item/ItemPersistenceService.cs', 'Jellyfin.Server.Implementations/Item/BaseItemMapper.cs',
  'Jellyfin.Server.Implementations/Item/BaseItemRepository.Querying.cs',
];
let pending;
export function currentConfiguredImagePathsNative() { return pending ??= capture(); }

async function capture() {
  const output = assertValidationOutputChild(path.join(validationOutputRoot(), 'configured-image-paths-' + randomUUID()));
  await mkdir(output);
  const initialReport = { historicalRecordingReused: false, nativeExecutionRecorded: false, captures: [] as Array<{ label: string; record: unknown; observation: Awaited<ReturnType<typeof describeFile>> ; sqlite?: { loaded: unknown; supplied: unknown }; }>, inputs: [] as Array<Awaited<ReturnType<typeof describeFile>>>, sourceBindings: [] as Array<{ relativePath: string; actual: unknown }>,
    scope: 'Three actual metadata-path boundaries: completed URL download, opened image target before copy, and SaveItems row mapping. Paths, image files/bytes, SQLite image/item rows and current cold reads; no CLR identity or private counter acceptance.',
    phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & {
    build?: { identitySha256: string; runtimeEntriesSha256: unknown; receipt: Awaited<ReturnType<typeof describeFile>> };
    independentNativeCapturesAgree?: boolean;
    error?: ReturnType<typeof failureValue>;
  } = initialReport;
  try {
    for (const filename of [new URL('./input.json', root), new URL('./Program.cs', root), new URL('./Oracle.csproj', root),
      new URL('./capture.mts', root), new URL('../../../images/fixtures/processor/single.png', root), new URL('../../../images/fixtures/http/backdrop.jpg', root)])
      report.inputs.push(await describeFile(fileURLToPath(filename)));
    const build = await verifyNativeBuild();
    report.build = { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256,
      receipt: await describeFile(path.join(build.root, 'receipts/build-receipt.json')) };
    const manifest = JSON.parse(await readFile(path.join(build.root, 'source-offer/jellyfin-source-manifest.json'), 'utf8'));
    for (const relativePath of sources) {
      const expected = manifest.files.find((value: { path: string }) => value.path === relativePath); assert.ok(expected, relativePath);
      const actual = await describeFile(path.join(build.root, 'source', relativePath));
      assert.equal(actual.sha256, expected.sha256, relativePath); report.sourceBindings.push({ relativePath, actual });
    }
    let native;
    for (const label of ['native-first', 'native-repeat']) {
      const directory = path.join(output, label);
      const record = await recordOracle({ project: fileURLToPath(new URL('./Oracle.csproj', root)), output: directory,
        args: [fileURLToPath(new URL('./input.json', root)), '{output}/native.json',
          fileURLToPath(new URL('../../../images/fixtures/processor/single.png', root)),
          fileURLToPath(new URL('../../../images/fixtures/http/backdrop.jpg', root))] });
      const filename = path.join(directory, 'native.json');
      report.captures.push({ label, record, observation: await describeFile(filename) });
      assert.equal(record.passed, true); assert.equal(record.build.status, 0); assert.equal(record.process!.status, 0);
      const bytes = await readFile(filename), observed = JSON.parse(bytes.toString('utf8'));
      assert.equal(record.outputs.find(value => value.filename === filename)?.sha256, hash(bytes));
      assert.equal(observed.inputSha256, hash(await readFile(new URL('./input.json', root))));
      assert.equal(observed.imageSha256, hash(picture)); assert.equal(observed.previousImageSha256, hash(previousPicture));
      assert.deepEqual(observed.failures, []); assert.deepEqual(observed.results.map((value: { name: unknown }) => value.name), input.map(value => value.name));
      for (const name of ['jellyfin', 'Emby.Server.Implementations', 'MediaBrowser.Controller', 'MediaBrowser.Providers', 'Jellyfin.Server.Implementations'])
        assert.ok(observed.assemblies.some((value: { name: string }) => value.name === name), 'The executed source assembly must be recorded: ' + name);
      for (const assembly of observed.assemblies) {
        const actual = await describeFile(path.join(build.runtime, assembly.name + '.dll'));
        assert.equal(actual.available, true, assembly.name); assert.equal(assembly.sha256, actual.sha256, assembly.name);
      }
      const sqlite = await describeFile(path.join(build.runtime, 'runtimes', observed.sqlite.runtimeIdentifier, 'native', observed.sqlite.name));
      assert.equal(sqlite.available, true); assert.equal(sqlite.sha256, observed.sqlite.sha256);
      report.captures.at(-1)!.sqlite = { loaded: observed.sqlite, supplied: sqlite };
      assert.equal(observed.results.find((value: { name: string }) => value.name === 'path-update-after-target-open').resources.sourceClosed, true);
      assert.ok(observed.results.every((value: { resources: { serverClosed: unknown } }) => value.resources.serverClosed));
      if (native) assert.deepEqual(observed.results.map((value: { business: unknown }) => value.business), native.results.map((value: { business: unknown }) => value.business));
      else native = observed;
    }
    const after = await verifyNativeBuild(); assert.equal(after.identitySha256, build.identitySha256);
    assert.equal(after.runtimeEntriesSha256, build.runtimeEntriesSha256);
    report.nativeExecutionRecorded = true; report.independentNativeCapturesAgree = true;
    await mkdir(path.join(output, 'candidate'));
    return { output, native, report };
  } catch (error) { report.error = failureValue(error); throw error; }
  finally { await writeFile(path.join(output, 'capture-report.json'), json(report), { flag: 'wx' }); }
}

export function failureValue(error: unknown, ancestors: object[] = []): unknown {
  const errorFields = error as Record<string, unknown> & { errors: readonly unknown[] };
  if (error == null || typeof error !== 'object') return error;
  if (ancestors.includes(error)) return { message: errorFields.message, code: errorFields.code, status: errorFields.status, statusCode: errorFields.statusCode, cycle: true };
  const next = [...ancestors, error];
  return Object.fromEntries(['name', 'message', 'code', 'status', 'statusCode', 'storageCode', 'errno', 'syscall', 'path', 'stack', 'cause', 'errors', 'details', 'actual', 'expected', 'operator']
    .filter(key => key in error).map(key => [key, key === 'errors' ? [...errorFields.errors].map(value => failureValue(value, next))
      : key === 'cause' ? failureValue(errorFields.cause, next) : errorFields[key]] as const));
}

export async function recordConfiguredImagePathsCandidate(name: string, observation: { name: string; failures: unknown; cleanup: unknown }) {
  const { output } = await currentConfiguredImagePathsNative();
  assert.ok(input.some(value => value.name === name));
  await writeFile(path.join(output, 'candidate', name + '.json'), json(observation), { flag: 'wx' });
}
