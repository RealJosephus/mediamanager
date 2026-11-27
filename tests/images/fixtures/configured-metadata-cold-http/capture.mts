import type { BinaryLike } from 'node:crypto';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeFile } from '../../../../tools/validation/inventory.ts';
import { verifyNativeBuild } from '../../../../tools/validation/native-build-inputs.ts';
import { compileOracle } from '../../../../tools/validation/oracle.ts';
import { assertValidationOutputChild, validationOutputRoot } from '../../../../tools/validation/paths.ts';
import { dateTicks } from '../../../../src/library/records.js';

const root = new URL('./', import.meta.url);
export const inputBytes = await readFile(new URL('./input.json', root));
export const input: typeof import('./input.json') = JSON.parse(inputBytes.toString('utf8'));
export const picture = await readFile(new URL('../../../images/fixtures/processor/single.png', root));
export const hash = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
export const json = (value: unknown) => JSON.stringify(value, (_key, entry) => typeof entry === 'bigint' ? entry.toString() : entry, 2) + '\n';
const significantHeaders = ['content-type', 'content-length', 'content-language', 'content-disposition', 'etag', 'cache-control',
  'pragma', 'last-modified', 'vary', 'transfermode.dlna.org', 'realtimeinfo.dlna.org'];
export const wire = (value: { name: string; status: undefined | number; headers: Record<string, unknown>; body: { bytes: number; sha256: string; base64: string; } }) => ({ name: value.name, status: value.status,
  headers: Object.fromEntries(significantHeaders.filter(name => value.headers[name] != null).map(name => [name, value.headers[name]] as const)),
  body: value.body });
export const business = (value: { images: Array<{ modified: unknown }> }) => ({ ...value, images: value.images.map((image) => ({ ...image,
  modified: image.modified == null ? null : dateTicks(image.modified) })) });

const sourcePaths = [
  'Jellyfin.Api/Controllers/ImageController.cs', 'Jellyfin.Api/Middleware/ExceptionMiddleware.cs',
  'src/Jellyfin.Drawing/ImageProcessor.cs', 'src/Jellyfin.Drawing.Skia/SkiaEncoder.cs',
  'MediaBrowser.Providers/Manager/ProviderManager.cs', 'MediaBrowser.Providers/Manager/ImageSaver.cs',
  'MediaBrowser.Controller/Entities/BaseItem.cs', 'Emby.Server.Implementations/Library/LibraryManager.cs',
  'Emby.Server.Implementations/Configuration/ServerConfigurationManager.cs',
  'Emby.Server.Implementations/ApplicationHost.cs', 'Emby.Server.Implementations/ServerApplicationPaths.cs',
  'Emby.Server.Implementations/IO/ManagedFileSystem.cs', 'Emby.Server.Implementations/Serialization/MyXmlSerializer.cs',
  'Jellyfin.Server.Implementations/Item/ItemPersistenceService.cs', 'Jellyfin.Server.Implementations/Item/BaseItemMapper.cs',
  'Jellyfin.Server.Implementations/Item/BaseItemRepository.Querying.cs',
];
let pending;
export function currentColdMetadataImageNative() { return pending ??= capture(); }

async function capture() {
  const output = assertValidationOutputChild(path.join(validationOutputRoot(), 'configured-metadata-cold-http-' + randomUUID()));
  await mkdir(output);
  const initialReport = { historicalRecordingReused: false, nativeExecutionRecorded: false, inputs: [] as Array<Awaited<ReturnType<typeof describeFile>>>, sourceBindings: [] as Array<{ relativePath: string; actual: unknown }>, captures: [] as Array<{ label: string; record: unknown; observation: Awaited<ReturnType<typeof describeFile>> }>,
    scope: 'Real A image save and image SQL, persisted current B configuration, fresh Native paths/repository/controller/processor/PhysicalFile HTTP; Node cold runtime uses explicit Local metadata mappings. Full raw headers/bodies remain recorded; comparisons reuse existing image HTTP significant headers and retain volatile Date/Age/server/timing only as diagnostics.',
    phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & {
    build?: { identitySha256: string; runtimeEntriesSha256: unknown; receipt: Awaited<ReturnType<typeof describeFile>> };
    independentNativeCapturesAgree?: boolean;
    failure?: ReturnType<typeof failureValue>;
  } = initialReport;
  try {
    for (const filename of ['input.json', 'Program.cs', 'Oracle.csproj', 'capture.mts'])
      report.inputs.push(await describeFile(fileURLToPath(new URL(filename, root))));
    report.inputs.push(await describeFile(fileURLToPath(new URL('../../../images/fixtures/processor/single.png', root))));
    const build = await verifyNativeBuild();
    report.build = { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256,
      receipt: await describeFile(path.join(build.root, 'receipts/build-receipt.json')) };
    const manifest = JSON.parse(await readFile(path.join(build.root, 'source-offer/jellyfin-source-manifest.json'), 'utf8'));
    for (const relativePath of sourcePaths) {
      const expected = manifest.files.find((value: { path: string }) => value.path === relativePath); assert.ok(expected, relativePath);
      const actual = await describeFile(path.join(build.root, 'source', relativePath));
      assert.equal(actual.available, true); assert.equal(actual.sha256, expected.sha256, relativePath);
      report.sourceBindings.push({ relativePath, actual });
    }
    let native;
    const oracle = await compileOracle({ project: fileURLToPath(new URL('./Oracle.csproj', root)), output: path.join(output, 'build') });
    for (const label of ['native-first', 'native-repeat']) {
      const directory = path.join(output, label);
      const record = await oracle.record({ output: directory,
        args: [fileURLToPath(new URL('./input.json', root)), '{output}/native.json',
          fileURLToPath(new URL('../../../images/fixtures/processor/single.png', root))] });
      const filename = path.join(directory, 'native.json'); report.captures.push({ label, record, observation: await describeFile(filename) });
      assert.equal(record.passed, true); assert.equal(record.build.status, 0); assert.equal(record.process!.status, 0);
      const bytes = await readFile(filename), observed = JSON.parse(bytes.toString('utf8'));
      assert.equal(record.outputs.find(value => value.filename === filename)?.sha256, hash(bytes));
      assert.equal(observed.inputSha256, hash(inputBytes)); assert.equal(observed.imageSha256, hash(picture));
      assert.deepEqual(observed.failures, []); assert.deepEqual(observed.diagnostics, []);
      assert.ok(Object.values(observed.cleanup).every(value => value === true));
      assert.equal(observed.business.images.length, 1);
      assert.equal(observed.business.images[0].Width, 1); assert.equal(observed.business.images[0].Height, 1);
      assert.ok(observed.business.images[0].blurhash?.length > 0);
      assert.equal(observed.business.metadataPath, '$STATE/metadata-b');
      assert.ok(observed.business.images[0].path.startsWith('$STATE/metadata-a/'));
      assert.deepEqual(observed.responses.map((value: { name: unknown }) => value.name), input.cases.map(value => value.name));
      assert.deepEqual(observed.responses.map((value: { status: unknown }) => value.status), [200, 200, 200, 304]);
      for (const response of observed.responses.filter((value: { name: string }) => ['cold-original', 'cold-tagged'].includes(value.name))) {
        assert.equal(response.body.bytes, picture.length); assert.equal(response.body.sha256, hash(picture));
        assert.equal(response.body.base64, picture.toString('base64'));
      }
      for (const name of ['Jellyfin.Api', 'Jellyfin.Drawing', 'Jellyfin.Drawing.Skia', 'MediaBrowser.Providers', 'Jellyfin.Server.Implementations'])
        assert.ok(observed.assemblies.some((value: { name: string }) => value.name === name), 'Executed source assembly provenance: ' + name);
      for (const assembly of observed.assemblies) {
        const actual = await describeFile(path.join(build.runtime, assembly.name + '.dll'));
        assert.equal(actual.available, true); assert.equal(actual.sha256, assembly.sha256);
      }
      for (const assembly of observed.frameworkAssemblies) {
        const actual = await describeFile(assembly.filename); assert.equal(actual.available, true); assert.equal(actual.sha256, assembly.sha256);
      }
      for (const library of observed.nativeLibraries) {
        const rid = library.Name === 'skia' && process.platform === 'darwin' ? 'osx' : library.runtimeIdentifier;
        const actual = await describeFile(path.join(build.runtime, 'runtimes', rid, 'native', library.filename));
        assert.equal(actual.available, true); assert.equal(actual.sha256, library.sha256);
      }
      if (native) {
        assert.deepEqual(business(observed.business), business(native.business));
        assert.deepEqual(observed.responses.map(wire), native.responses.map(wire));
      } else native = observed;
    }
    const after = await verifyNativeBuild(); assert.equal(after.identitySha256, build.identitySha256);
    assert.equal(after.runtimeEntriesSha256, build.runtimeEntriesSha256);
    report.nativeExecutionRecorded = true; report.independentNativeCapturesAgree = true;
    return { output, native, report };
  } catch (error) { report.failure = failureValue(error); throw error; }
  finally { await writeFile(path.join(output, 'capture-report.json'), json(report), { flag: 'wx' }); }
}

export function failureValue(error: unknown, ancestors: object[] = []): unknown {
  const errorFields = error as Record<string, unknown> & { errors: readonly unknown[] };
  if (error == null || typeof error !== 'object') return error;
  if (ancestors.includes(error)) return { message: errorFields.message, code: errorFields.code, status: errorFields.status, statusCode: errorFields.statusCode, cycle: true };
  const next = [...ancestors, error];
  return Object.fromEntries(['name', 'message', 'code', 'status', 'statusCode', 'storageCode', 'errno', 'syscall', 'path', 'stack',
    'cause', 'errors', 'details', 'actual', 'expected', 'operator'].filter(key => key in error).map(key => [key,
    key === 'cause' ? failureValue(errorFields.cause, next) : key === 'errors' ? [...errorFields.errors].map(value => failureValue(value, next)) : errorFields[key]] as const));
}

export async function recordColdMetadataImageCandidate(report: { requests: unknown[]; responses: unknown; cleanup: { warmRuntime?: boolean; warmDatabaseClosed?: boolean; privateDirectory?: boolean; }; scope: string; phaseAcceptance: boolean; releaseAcceptance: boolean }) {
  const { output } = await currentColdMetadataImageNative();
  await writeFile(path.join(output, 'candidate.json'), json(report), { flag: 'wx' });
}
