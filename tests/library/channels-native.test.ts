import { fixtureObject, fixtureValue } from '../helpers/required-fixture.ts';


import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { newNativeItemEntity } from '../../src/library/native-item-entity.js';
import { internalImagePath } from '../../src/metadata/image-paths.js';
import { createChannelDynamicImagePlugin } from '../../plugins/channel-images/index.js';
import { channelImages } from '../../src/plugins/channel-images.js';
import { makeInput } from './fixtures/channels/input.mts';
import { hash, comparable, openScenario, observe, plain, observeHttp, removeOwnedDirectory } from './fixtures/channels/scenario.mts';
import { errorObservation } from '../helpers/error-observation.ts';
import { projectProblemTrace } from '../helpers/http-body-projection.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance', 'postgres'];
const enabled = process.env.MEDIAMANAGER_JELLYFIN_DLL && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE && process.env.MEDIAMANAGER_TEST_POSTGRES;
const errorRecord = (error: unknown) => ({ value: errorObservation(error), raw: inspect(error, { depth: null, maxArrayLength: null }) });

test('installed Channel catalog, Features, Views and lazy display match actual native consumers with PostgreSQL and the real SDK host', {
  skip: !enabled, timeout: 900000,
}, async t => {
  const input = (makeInput() as (ReturnType<typeof import('./fixtures/channels/input.mts').makeInput>) & { imageBase64: string }); input.imageBase64 = (await readFile(new URL('../images/fixtures/http/poster.png', import.meta.url))).toString('base64');
  // This is a fixture document, not a native response: explicit null provider
  // collections must reach both consumers unchanged.
  const bytes = Buffer.from(JSON.stringify(input));
  const output = path.join(validationOutputRoot(), 'channels-' + randomUUID()); await mkdir(output);
  const inputFile = path.join(output, 'input.json'); await writeFile(inputFile, bytes);
  const privateRoot = path.join(output, 'private'); await mkdir(privateRoot);
  const initialReport = { comparisons: [] as Array<{ name: string; expected: unknown; actual: unknown; creates: (Awaited<ReturnType<typeof openScenario>>)['creates']; refreshes: (Awaited<ReturnType<typeof openScenario>>)['refreshes']; calls: (Awaited<ReturnType<typeof openScenario>>)['calls']; pages: (Awaited<ReturnType<typeof openScenario>>)['pages']; released: { states: number; cohorts: number; } } | { name: string; expected: unknown; actual: unknown } | { name: ({ name: string; supportedImages: string[]; existing: string[]; })['name']; supported: readonly (string | number)[]; changed: boolean; sources: { type: string | number; sha256: string; mimeType: string; HasImage: boolean; }[]; calls: (Awaited<ReturnType<typeof openScenario>>)['calls']; expected: unknown }>, differences: [] as Array<{ name: string; actual: unknown; expected: unknown; error: ReturnType<typeof errorRecord> }>, hardFailures: [] as Array<{ name: string | undefined; error: ReturnType<typeof errorRecord> }>, diagnostics: [] as Array<{ name: unknown; errors: unknown; raw: ReturnType<typeof inspect> }>, cleanup: {} as { referenceVerified?: boolean; privateInputs?: boolean; errors?: Array<{ value: unknown; raw: string; }> }, componentAcceptance: false, phaseAcceptance: false, releaseAcceptance: false,
    boundary: { actualNative: ['ChannelManager', 'ChannelsController', 'DtoService', 'UserViewManager', 'ChannelImageProvider', 'MVC binding/authorization/exception middleware'],
      node: ['PostgreSQL catalog query', 'bounded typed cohorts', 'PluginHost/SDK', 'ItemCreationService', 'MetadataRefreshHost', 'HTTP application'],
      controlledNative: ['library lookup', 'repository ID selection', 'creation persistence', 'metadata refresh callback', 'user/user-data lookup', 'empty chapter repository', 'empty physical and user roots'],
      excluded: ['native database queries', 'external item catalog fetch', 'latest execution', 'deletion execution', 'scheduled Channel refresh', 'media execution'] } };
  const report: typeof initialReport & {
    preparation?: unknown;
    sourceBindings?: Array<{ path: string; sha256: string; }>;
    http?: { actual: unknown; expected: unknown };
    failed?: typeof failed;
    failure?: null | { value: unknown; raw: string; };
  } = initialReport;
  let current: Awaited<ReturnType<typeof currentNativeReference>> | undefined, failed = false, failure;
  const closeScenario = async (fixture: Awaited<ReturnType<typeof import('./fixtures/channels/scenario.mts').openScenario>>, name: string) => {
    try { await fixture.close(); }
    finally {
      const observation = { name, errors: fixture.diagnostics.map((error: unknown) => errorRecord(error)),
        raw: inspect(fixture.diagnostics, { depth: null, maxArrayLength: null }) };
      report.diagnostics.push(observation); t.diagnostic(inspect(observation, { depth: null }));
    }
  };
  const runCase = (name: string | undefined, options: { timeout: number; } | {}, operation: () => Promise<void>) => t.test(name, options, async () => {
    try { await operation(); }
    catch (error) { report.hardFailures.push({ name, error: errorRecord(error) }); throw error; }
  });
  const compare = <Expected>(name: string, actual: unknown, expected: Expected) => {
    try { assert.deepEqual(actual, expected, name); }
    catch (error) { report.differences.push({ name, actual, expected, error: errorRecord(error) }); }
  };
  try {
    current = await currentNativeReference(); report.preparation = current.preparation;
    report.sourceBindings = await current.sourceBindings(['src/Jellyfin.LiveTv/Channels/ChannelManager.cs', 'src/Jellyfin.LiveTv/Channels/ChannelImageProvider.cs',
      'Jellyfin.Api/Controllers/ChannelsController.cs', 'Jellyfin.Api/Controllers/UserViewsController.cs', 'Emby.Server.Implementations/Library/UserViewManager.cs',
      'MediaBrowser.Controller/Channels/IChannel.cs', 'MediaBrowser.Controller/Channels/InternalChannelFeatures.cs', 'MediaBrowser.Controller/Channels/Channel.cs',
      'MediaBrowser.Controller/Channels/IDisableMediaSourceDisplay.cs', 'MediaBrowser.Controller/Channels/ISupportsLatestMedia.cs', 'MediaBrowser.Controller/Channels/ISupportsDelete.cs',
      'Emby.Server.Implementations/Dto/DtoService.cs', 'Emby.Server.Implementations/Library/LibraryManager.cs', 'Jellyfin.Server.Implementations/Item/BaseItemMapper.cs',
      'Emby.Server.Implementations/Chapters/ChapterManager.cs', 'MediaBrowser.Controller/Persistence/IChapterRepository.cs', 'Emby.Server.Implementations/Library/MediaSourceManager.cs',
      'Jellyfin.Server.Implementations/Item/BaseItemRepository.QueryBuilding.cs',
      'MediaBrowser.Controller/Entities/BaseItem.cs', 'src/Jellyfin.Drawing/ImageProcessor.cs', 'Jellyfin.Api/Middleware/ExceptionMiddleware.cs']);
    const receipt = await recordOracle({ project: 'tests/library/fixtures/channels/Oracle.csproj', output: path.join(output, 'native'),
      args: [inputFile, '{output}/native.json', path.join(privateRoot, 'native')] });
    assert.equal(receipt.passed, true);
    const nativeBytes = await readFile(path.join(output, 'native/native.json')), native = parseLosslessJson(nativeBytes.toString());
    assert.equal((native! as Record<string, unknown>).inputSha256, hash(bytes)); assert.equal(receipt.outputs.find(value => path.basename(value.filename) === 'native.json')!.sha256, hash(nativeBytes));
    for (const flag of ['actualChannelManager', 'actualChannelsController', 'actualDtoService', 'actualUserViewManager', 'actualLibraryIdentityAndViewSorter', 'nativeLibraryLookupAndPersistenceControlled', 'nativeMvcBindingExecuted', 'actualChannelImageProvider', 'actualChapterManager', 'actualMediaSourcePathProtocol']) assert.equal(fixtureValue(native, flag), true, flag);
    assert.equal((native! as Record<string, unknown>).EnableCaseSensitiveItemIds, true, 'Both fixture consumers use the actual default case-sensitive Channel identity.');
    for (const flag of ['nativeDatabaseOpened', 'mediaExecutionStarted']) assert.equal(fixtureValue(native, flag), false, flag);
    for (const assembly of (fixtureValue(native!, "assemblies") as unknown[])) assert.equal(hash(await readFile((fixtureValue(assembly, "filename") as Parameters<typeof readFile>[0]))), fixtureValue(assembly, "sha256"));
    type NativeChannelCase = Parameters<typeof openScenario>[1] & {
      name: string; creates: unknown; refreshes: unknown; calls: unknown; [field: string]: unknown;
    };
    for (const [index, sample] of input.cases.entries()) await runCase(sample.name, { timeout: 240000 }, async () => {
      const expected = ((fixtureValue(native!, "results") as ArrayLike<unknown>)[index] as NativeChannelCase); assert.equal(fixtureValue(expected, "name"), sample.name);
      const expectedFailures = { catalog: fixtureValue(sample, "catalogFail"), internalResult: (fixtureValue(sample, "internalFail") as number | null | undefined) ?? (sample.query.StartIndex! < 0 || sample.query.StartIndex! > 0 && !sample.providers.length ? 400
        : fixtureValue(sample, "catalogFail") && sample.user === false && sample.query.IsFavorite != null ? 400 : undefined), allFeatures: fixtureValue(sample, "featuresFail"),
      feature: fixtureValue(sample, "scalarFail") ?? (fixtureValue(sample, "featuresFail") && sample.providers.length === 1 ? fixtureValue(sample, "featuresFail") : undefined), views: fixtureValue(sample, "viewFail") };
      for (const [stage, status] of Object.entries(expectedFailures)) {
        if (!fixtureValue(expected, stage)) continue;
        if (status) {
          assert.equal((expected[(stage as keyof typeof expected)] as { failure: { status: unknown } }).failure?.status, status, sample.name + ' native ' + stage + ' must observe its declared invalid input');
        }
        else assert.equal(fixtureValue(expected, stage, "failure"), undefined, sample.name + ' native ' + stage + ' must succeed: ' + stringifyNativeJson(fixtureValue(expected[(stage as keyof typeof expected)], "failure")));
      }
      const fixture = await openScenario(sample, expected, path.join(privateRoot, 'node-' + index));
      let actual: Awaited<ReturnType<typeof fixture.observeAll>>;
      try {
        actual = await fixture.observeAll();
        for (const stage of (['internalResult', 'catalog', 'allFeatures', 'feature', 'views'] as const)) compare(sample.name + ': ' + stage, plain(comparable(actual[stage])), plain(comparable(expected[stage])));
        compare(sample.name + ': actual create order/fields', fixture.creates, (expected.creates as Parameters<typeof compare>[2]));
        compare(sample.name + ': actual refresh order/ForceSave', fixture.refreshes, (expected.refreshes as Parameters<typeof compare>[2]));
        compare(sample.name + ': actual provider calls', fixture.calls, (expected.calls as Parameters<typeof compare>[2]));
        assert.ok(fixture.pages.every(count => (count as number) <= 128), stringifyNativeJson(fixture.pages));
        if (index === 0) {
          assert.equal((fixtureValue(native!, "httpResults") as Record<string, unknown>).actualMvc, true); assert.equal((fixtureValue(native!, "httpResults") as Record<string, unknown>).hostStopped, true); assert.equal((fixtureValue(native!, "httpResults") as Record<string, unknown>).hostDisposed, true);
          const actualHttp = await observeHttp(fixture, input.httpCases), expectedHttp = ((native! as Record<string, unknown>).httpResults as { observations: Array<unknown> });
          const wire = (result: { name: string; path: string; status: number; body: string; json: unknown; contentType: null | string; diagnostics: unknown[]; }) => { const json = projectProblemTrace(result.json && structuredClone(result.json), result.status);
            return { status: result.status, contentType: result.contentType?.trim() ?? null, ...(json ? { json } : { body: result.body }) }; };
          for (const [requestIndex, request] of input.httpCases.entries()) {
            const actualWire = actualHttp.observations[requestIndex], expectedWire = expectedHttp.observations[requestIndex];
            assert.equal(actualWire.path, request.path); assert.equal(fixtureValue(expectedWire, "path"), request.path);
            compare('actual MVC wire: ' + request.name, wire(actualWire), wire((expectedWire as Parameters<typeof wire>[0])));
            const expectedStatus = ({ 'regular cross-user is forbidden': 403,
              'positive offset exact GetRange error': 400,
              'Features empty Guid actual lookup': 400,
              'Features retained missing Guid': 400 })[request.name];
            if (expectedStatus !== undefined) {
              assert.equal(actualWire.status, fixtureValue(expectedWire, "status")); assert.equal(fixtureValue(expectedWire, "status"), expectedStatus);
            }
          }
          report.http = { actual: actualHttp, expected: expectedHttp };
        }
        const released = await fixture.released();
        if (sample.name.includes('unsaved warm')) {
          const item = actual.catalog.value!.Items.find((value) => value.Name === 'Warm unsaved Alpha'); assert.ok(item);
          assert.equal(Object.keys(fixtureObject(item, 'ImageTags')).length, 1);
          const stored = (await fixture.database.rows('BaseItems')).find(value => value.Name === 'Saved Alpha'); assert.ok(stored, 'The actual cache consumer must not save the warm edit.');
          assert.equal((await fixture.database.rows('BaseItemImageInfos')).length, 0, 'The warm image is not a repository image.');
        }
        report.comparisons.push({ name: sample.name, expected, actual, creates: fixture.creates, refreshes: fixture.refreshes, calls: fixture.calls, pages: fixture.pages, released });
      } finally { await closeScenario(fixture, sample.name); }
    });
    type NativeDisplayCase = Parameters<Awaited<ReturnType<typeof openScenario>>['display']>[1] & {
      name: string; result: { failure?: { status: number; Message: unknown }; value?: unknown };
    };
    for (const [index, sample] of input.displayCases.entries()) await runCase(sample.name, {}, async () => {
      const expected = ((fixtureValue(native!, "displayResults") as ArrayLike<unknown>)[index] as NativeDisplayCase); assert.equal(fixtureValue(expected, "name"), sample.name);
      if (sample.failure) assert.equal(expected.result.failure?.status, sample.failure);
      else assert.equal(fixtureValue(expected, "result", "value"), sample.value);
      const fixture = await openScenario({ ...sample, seeds: [], query: {}, user: false }, { metadataPath: path.join(privateRoot, 'display-' + index), beforeRows: [], userData: [], identities: [] }, path.join(privateRoot, 'display-node-' + index));
      try { const actual = await observe(() => fixture.display(sample, expected)); compare(sample.name, comparable(actual), comparable(expected.result));
        report.comparisons.push({ name: sample.name, expected: fixtureValue(expected, "result"), actual }); await fixture.released(); }
      finally { await closeScenario(fixture, sample.name); }
    });
    for (const [index, sample] of input.imageCases.entries()) await runCase(sample.name, {}, async () => {
      const expected = ((fixtureValue(native!, "imageResults") as ArrayLike<unknown>)[index] as { supported: unknown; changed: unknown; sources: unknown; calls: unknown }); assert.equal(fixtureValue(expected, "name"), sample.name); assert.equal(fixtureValue(expected, "disposed"), sample.supportedImages.length);
      const fixture = await openScenario({ providers: [{ name: 'Images', kind: 'plain', features: {}, recordImages: true,
        supportedImages: sample.supportedImages, imageBase64: input.imageBase64 }], seeds: [], query: {}, user: false },
      { metadataPath: (fixtureValue(expected, "metadataPath") as string), beforeRows: [], identities: [], userData: [] }, path.join(privateRoot, 'image-node-' + index));
      try {
        const item = newNativeItemEntity('MediaBrowser.Controller.Channels.Channel'); item.Id = item.ChannelId = (fixtureValue(expected, "id") as string); item.Name = 'Images';
        item.ImageInfos = sample.existing.map(Type => ({ Type, Path: 'controlled', Width: 64, Height: 32 }));
        const provider = createChannelDynamicImagePlugin(channelImages(fixture.channels)).providers[0];
        const supported = await provider.imageTypesFor((item as Parameters<typeof provider.imageTypesFor>[0]), {}), changed = await provider.hasChanged((item as Parameters<typeof provider.hasChanged>[0]), {}), sources: Array<{ type: string | number; sha256: string; mimeType: string; HasImage: boolean }> = [] as Array<{ type: string | number; sha256: string; mimeType: string; HasImage: true; }>;
        for (const type of supported) { const image = await provider.getImage((item as Parameters<typeof provider.getImage>[0]), { type }); sources.push({ type, sha256: hash(image!.bytes), mimeType: image!.mimeType, HasImage: true }); }
        compare(sample.name + ': supported', supported, (expected.supported as Parameters<typeof compare>[2])); compare(sample.name + ': monitor', changed, (expected.changed as Parameters<typeof compare>[2]));
        compare(sample.name + ': owned original bytes', sources, (expected.sources as Parameters<typeof compare>[2])); compare(sample.name + ': callback order', fixture.calls, (expected.calls as Parameters<typeof compare>[2]));
        assert.equal(internalImagePath(item, (fixtureValue(expected, "metadataPath") as string)), fixtureValue(expected, "internalPath"));
        report.comparisons.push({ name: sample.name, supported, changed, sources, calls: fixture.calls, expected }); await fixture.released();
      } finally { await closeScenario(fixture, sample.name); }
    });
    assert.deepEqual(report.hardFailures, [], stringifyNativeJson(report.hardFailures));
    assert.deepEqual(report.differences, [], stringifyNativeJson(report.differences)); report.componentAcceptance = true;
  } catch (error) { failed = true; failure = error; throw error; }
  finally {
    report.failed = failed; report.failure = failed ? errorRecord(failure) : null;
    const cleanup = [];
    try { await current?.finish(); report.cleanup.referenceVerified = true; } catch (error) { cleanup.push(error); }
    try { await removeOwnedDirectory(output, privateRoot); report.cleanup.privateInputs = true; } catch (error) { cleanup.push(error); }
    if (cleanup.length) { report.componentAcceptance = false; report.cleanup.errors = cleanup.map(error => errorRecord(error)); }
    try { await writeFile(path.join(output, 'comparison.json'), stringifyNativeJson(report)!); } catch (error) { cleanup.push(error); }
    if (cleanup.length) throw new AggregateError(failed ? [failure, ...cleanup] : cleanup,
      'Channel component and cleanup failed.', { cause: failed ? failure : cleanup[0] });
  }
});
