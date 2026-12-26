import { fixtureField, fixtureObject, requireFixture } from '../helpers/required-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { readNativeMediaSourceInfoList } from '../../src/playback/live-stream-info.js';
import { normalizeChannelMediaSources, readChannelStaticMediaSources, channelMediaSourceCachePath } from '../../src/library/channel-static-media-sources.js';
import { newNativeItemEntity } from '../../src/library/native-item-entity.js';
import { dtoOptions, inheritedOriginalLanguage, projectItem } from '../../src/library/dto.js';
import { idKey } from '../../src/library/records.js';
import { testFileSystem } from '../storage/plugin-files.ts';
import { makeInput } from './fixtures/channel-static-media-sources/input.mts';
import { canonicalSourceObservation, errorRecord, hash, observe, openScenario, projectDto, projectSource, within, type NativeScenario } from './fixtures/channel-static-media-sources/scenario.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance', 'postgres'];
const enabled = process.env.MEDIAMANAGER_JELLYFIN_DLL && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE && process.env.MEDIAMANAGER_TEST_POSTGRES;

test('saved Channel media sources match actual file reader, normalization, BaseItem, MediaSourceManager and DTO consumers with real PostgreSQL', {
  skip: !enabled, timeout: 600000,
}, async () => {
  const input = makeInput(), bytes = Buffer.from(requireFixture(stringifyNativeJson(input), 'channel media source input'));
  const output = path.join(validationOutputRoot(), 'channel-static-media-sources-' + randomUUID()); await mkdir(output);
  const inputFile = path.join(output, 'input.json'); await writeFile(inputFile, bytes);
  const privateRoot = path.join(output, 'private-native');
  const initialReport = { comparisons: [] as Array<unknown>, normalization: [] as Array<{ result: unknown; after: ReturnType<typeof readNativeMediaSourceInfoList> }>, differences: [] as Array<{ name: string; actual: unknown; expected: unknown; error: ReturnType<typeof errorRecord> }>, cleanup: {} as Partial<Record<string, boolean>>, phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & {
    preparation?: unknown;
    sourceBindings?: Array<{ path: string; sha256: string; }>;
    pathCases?: Array<{ actual: string; nativeType: unknown; id: unknown; channelId: unknown; metadataPath: undefined | null | string; expectedPath: unknown; }>;
    dtoCases?: Array<unknown>;
    sourceQueries?: Array<{ ids: unknown; }>;
    heldClose?: { handleClosed: number; rejectedNewAdmission: boolean; oldAdmissionCompleted: boolean; };
    passed?: boolean;
    error?: ReturnType<typeof errorRecord>;
  } = initialReport;
  let current: Awaited<ReturnType<typeof currentNativeReference>>, fixture: Awaited<ReturnType<typeof openScenario>>, failure;
  const compare = (name: string, actual: unknown, expected: unknown) => {
    try { assert.deepEqual(actual, expected, name); }
    catch (error) { report.differences.push({ name, actual, expected, error: errorRecord((error as { nativeException: unknown; name: unknown; status: unknown; statusCode: unknown; message: unknown; stack: unknown; })) }); }
  };
  const comparable = (observation: { failure?: unknown; value?: unknown }) => {
    if (!observation.failure) return { value: observation.value };
    const status = fixtureField(observation.failure, 'status');
    return { failure: { status, ...(status === 400 ? { Message: fixtureField(observation.failure, 'Message') } : {}) } };
  };
  try {
    current = await currentNativeReference(); report.preparation = current.preparation;
    report.sourceBindings = await current.sourceBindings(['src/Jellyfin.LiveTv/Channels/ChannelManager.cs',
      'MediaBrowser.Controller/Entities/BaseItem.cs', 'MediaBrowser.Controller/Entities/Video.cs', 'MediaBrowser.Controller/Channels/Channel.cs',
      'MediaBrowser.Controller/Entities/TV/Episode.cs', 'MediaBrowser.Controller/Entities/TV/Season.cs',
      'Emby.Server.Implementations/Library/MediaSourceManager.cs', 'Emby.Server.Implementations/Dto/DtoService.cs',
      'Emby.Server.Implementations/Localization/LocalizationManager.cs', 'Emby.Server.Implementations/Localization/iso6392.txt',
      'MediaBrowser.Model/Globalization/LocalizationManagerExtensions.cs', 'Emby.Server.Implementations/Library/MediaStreamSelector.cs', 'Jellyfin.Data/UserEntityExtensions.cs', 'src/Jellyfin.Extensions/ReadOnlyListExtension.cs',
      'MediaBrowser.Controller/Library/VersionPlaybackSelector.cs', 'MediaBrowser.Model/Dto/MediaSourceInfo.cs',
      'MediaBrowser.Model/Entities/MediaStream.cs', 'Jellyfin.Server.Implementations/Item/BaseItemMapper.cs', 'Jellyfin.Api/Middleware/ExceptionMiddleware.cs']);
    const receipt = await recordOracle({ project: 'tests/library/fixtures/channel-static-media-sources/Oracle.csproj',
      output: path.join(output, 'native'), args: [inputFile, '{output}/native.json', privateRoot] });
    const nativeBytes = await readFile(path.join(output, 'native/native.json')), native = parseLosslessJson(nativeBytes.toString()) as { inputSha256: string; assemblies: Array<{ filename: unknown; sha256: unknown }>; results: NativeScenario[]; normalization: Array<{ result: Parameters<typeof canonicalSourceObservation>[0]; after: Array<{ [key: string]: unknown; DefaultAudioIndexSource: number; MediaStreams: Array<Record<string, unknown>>; MediaAttachments: unknown; }> }>; pathCases: Array<{ nativeType: unknown; id: unknown; channelId: unknown; metadataPath: undefined | null | string; expectedPath: unknown }>; dtoCases: Array<{ nativeType: unknown; channelId: unknown; result: { failure?: { status: number; Message: unknown; }; value: unknown; } }>; [key: string]: unknown };
    assert.equal(receipt.passed, true); assert.equal(native!.inputSha256, hash(bytes));
    assert.equal(receipt.outputs.find(value => path.basename(value.filename) === 'native.json')!.sha256, hash(nativeBytes));
    for (const flag of ['actualChannelManagerSavedReader', 'actualBaseItemMediaSources', 'actualMediaSourceManager', 'actualDtoService', 'actualTypedMapper', 'nativeLibraryAndUserDataLookupsControlled']) assert.equal(native![flag], true, flag);
    for (const flag of ['nativeDatabaseOpened', 'originalMediaOpened', 'recordingOrTranscodingStarted']) assert.equal(native![flag], false, flag);
    for (const assembly of native!.assemblies) assert.equal(hash(await readFile((assembly.filename as Parameters<typeof readFile>[0]))), assembly.sha256);
    const series = Object.assign(newNativeItemEntity('MediaBrowser.Controller.Entities.TV.Series'), { Id: input.visibleId, OriginalLanguage: 'zho' });
    const season = Object.assign(newNativeItemEntity('MediaBrowser.Controller.Entities.TV.Season'),
      { Id: input.alternateId, SeriesId: series.Id, ParentId: series.Id, OriginalLanguage: 'eng' });
    const episode = Object.assign(newNativeItemEntity('MediaBrowser.Controller.Entities.TV.Episode'),
      { Id: input.itemId, SeriesId: series.Id, ParentId: season.Id });
    const byId = new Map([[idKey(series.Id), series], [idKey(season.Id), season]]);
    const languages = [inheritedOriginalLanguage(episode, byId), inheritedOriginalLanguage(season, byId)];
    episode.SeriesId = input.missingId;
    languages.push(inheritedOriginalLanguage(episode, byId));
    episode.SeriesId = '0'.repeat(32);
    languages.push(inheritedOriginalLanguage(episode, byId));
    Object.assign(episode, { OriginalLanguage: '' });
    languages.push(inheritedOriginalLanguage(episode, byId));
    Object.assign(episode, { OriginalLanguage: 'eng' });
    languages.push(inheritedOriginalLanguage(episode, byId));
    assert.deepEqual(native!.languages, ['zh', 'en', null, 'zh', '', 'en']);
    assert.deepEqual(languages, native!.languages);
    const originals = native!.originalLanguages as { input: string | null; language: string | null }[];
    assert.equal(originals.length, 13);
    for (const sample of originals) {
      Object.assign(episode, { OriginalLanguage: sample.input });
      assert.equal(episode.OriginalLanguage, sample.language, 'OriginalLanguage setter for ' + sample.input);
    }
    fixture = await openScenario(input);
    for (const [index, sample] of input.cases.entries()) {
      const expected = native!.results[index]; assert.equal(fixtureValue(expected, "name"), sample.name); assert.equal(fixtureValue(expected, "cacheSha256After"), fixtureValue(expected, "cacheSha256"));
      for (const stage of ['direct', 'baseSources', 'staticSources', 'playbackSources', 'dto']) {
        const allowed = fixtureField(fixtureField(sample, 'expectedNativeFailures'), stage);
        const error = fixtureField(fixtureField(expected, stage), 'failure');
        if (!allowed) assert.equal(error, undefined, sample.name + ': ' + stage + ' must succeed with every readonly native dependency bound: ' + stringifyNativeJson(error));
        else {
          assert.ok(error, sample.name + ': ' + stage + ' must exercise its explicit invalid input.');
          assert.equal(fixtureField(error, 'status'), fixtureField(allowed, 'status'));
          const message = fixtureField(allowed, 'Message');
          if (message) assert.equal(fixtureField(error, 'Message'), message);
        }
      }
      if (fixtureValue(sample, "expectFallback")) {
        assert.deepEqual(fixtureValue(expected, "direct", "value"), []);
        for (const stage of ['baseSources', 'staticSources', 'playbackSources']) {
          assert.equal(fixtureValue(expected, stage, "value", "length"), 1); assert.equal(fixtureValue(expected, stage, "value", 0, "Path"), path.join((fixtureValue(expected, "root") as string), 'original.mkv'));
          assert.equal(fixtureValue(expected, stage, "value", 0, "Protocol"), 'File');
        }
        assert.equal(fixtureValue(expected, "dto", "value", "MediaSources", "length"), 1); assert.equal(fixtureValue(expected, "dto", "value", "MediaSources", 0, "Path"), path.join((fixtureValue(expected, "root") as string), 'original.mkv'));
      }
      const scenario = await fixture.prepare(sample, expected);
      assert.equal(channelMediaSourceCachePath(scenario.item!, expected.metadataPath), fixtureValue(expected, "cachePath"));
      const initialActual = { name: sample.name, direct: await observe(() => readChannelStaticMediaSources(scenario.item!, { metadataPath: expected.metadataPath, fileSystem: testFileSystem })),
        baseSources: await observe(scenario.base), staticSources: await observe(scenario.static), playbackSources: await observe(scenario.playback),
        dto: await observe(scenario.dto), liveSources: await observe(scenario.live) };
      const actual: typeof initialActual & { owners?: { states: number; cohorts: number; }; [key: string]: unknown } = initialActual;
      for (const stage of ['direct', 'baseSources', 'staticSources', 'playbackSources']) compare(sample.name + ': ' + stage,
        comparable(canonicalSourceObservation(actual[stage]!)), comparable(canonicalSourceObservation((expected[(stage as keyof typeof expected)] as Parameters<typeof canonicalSourceObservation>[0]))));
      compare(sample.name + ': readonly getLiveMediaSources', comparable(canonicalSourceObservation(actual.liveSources)), comparable(canonicalSourceObservation(expected.baseSources)));
      const actualDto = actual.dto.failure ? actual.dto : { value: projectDto(actual.dto.value) };
      const expectedDto = fixtureValue(expected, "dto", "failure") ? fixtureValue(expected, "dto") : { value: { ...fixtureObject(fixtureValue(expected, "dto"), "value"),
        MediaSources: ((fixtureValue(expected, "dto", "value", "MediaSources") as unknown[]) as Array<Parameters<typeof projectSource>[0]>)?.map(projectSource) ?? null, MediaStreams: fixtureValue(expected, "dto", "value", "MediaStreams") ?? null,
        MediaSourceCount: fixtureValue(expected, "dto", "value", "MediaSourceCount") ?? null } };
      compare(sample.name + ': DTO/source stream/count/channel name', comparable(actualDto), comparable((expectedDto as Parameters<typeof comparable>[0])));
      actual.owners = await scenario.assertUnchanged(); report.comparisons.push({ ...actual, native: expected });
      await writeFile(path.join(output, 'progress.json'), stringifyNativeJson(report) + '\n');
    }
    for (const [index, sample] of input.normalizeCases.entries()) {
      const item = Object.assign(newNativeItemEntity('MediaBrowser.Controller.Entities.Video'), { Id: input.itemId, RunTimeTicks: 60000000000n });
      const sources = readNativeMediaSourceInfoList(Buffer.from(requireFixture(stringifyNativeJson(sample), 'channel source normalization input')));
      const result = await observe(() => normalizeChannelMediaSources(item, sources!));
      compare('normalization failure/mutation ' + index, comparable(canonicalSourceObservation(result)), comparable(canonicalSourceObservation(native!.normalization[index].result!)));
      compare('normalization mutated prefix ' + index, (sources! as Array<Parameters<typeof projectSource>[0]>).map(projectSource), (native!.normalization[index].after as Array<Parameters<typeof projectSource>[0]>).map(projectSource));
      report.normalization.push({ result, after: sources });
    }
    report.pathCases = [];
    for (const sample of native!.pathCases) {
      const item = Object.assign(newNativeItemEntity(sample.nativeType), { Id: sample.id, ChannelId: sample.channelId });
      const actual = channelMediaSourceCachePath(item, sample.metadataPath); assert.equal(actual, sample.expectedPath);
      report.pathCases.push({ ...sample, actual });
    }
    report.dtoCases = [];
    for (const sample of native!.dtoCases) {
      const item = Object.assign(newNativeItemEntity(sample.nativeType), { Id: input.itemId, ChannelId: sample.channelId, Name: 'Unselected display' });
      const actual = await observe(() => fixture.database.withConnection(async (db) => {
        const state = await fixture.library.load(db, null, { baseRows: [] });
        try {
          state.items.push(item); state.byId.set(idKey(item.Id), item);
          const dto = await projectItem(item, state, null, dtoOptions({ enableimages: false, enableuserdata: false }), fixture.library.options);
          return { SourceType: dto.SourceType ?? null, ChannelName: dto.ChannelName ?? null, EnableMediaSourceDisplay: dto.EnableMediaSourceDisplay ?? null };
        } finally { await state.dispose({ session: db }); }
      }));
      compare('unselected display and final ChannelName lookup: ' + sample.nativeType + ':' + sample.channelId, comparable(actual), comparable(sample.result));
      report.dtoCases.push({ ...sample, actual });
    }
    assert.ok(fixture.sourceQueries.some(value => value.ids.length === 128));
    assert.ok(fixture.sourceQueries.every(value => value.ids.length <= 128), 'Saved input IDs must be queried in bounded SQL batches.');
    report.sourceQueries = fixture.sourceQueries;
    const heldIndex = input.cases.findIndex(sample => sample.name === 'one empty id receives item id');
    const held = await fixture.prepare(input.cases[heldIndex], native!.results[heldIndex]);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let handlesClosed = 0, closing: ReturnType<typeof fixture.library.close> | undefined, pending: ReturnType<typeof observe> | undefined, closeSettled = false;
    fixture.library.options.fileSystem = new Proxy(testFileSystem, { get(target, key) {
      if (key === 'openRead') return async (...args: Parameters<typeof target.openRead>) => {
        const handle = await target.openRead(...args); entered.resolve(); await release.promise;
        let disposed; return { ...handle, close() { return disposed ??= Promise.resolve().then(async () => { handlesClosed++; await handle.close(); }); } };
      };
      const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
    } });
    try {
      pending = observe(held.live); await within(entered.promise, 'admitted metadata cache reader');
      closing = fixture.library.close(); closing.then(() => { closeSettled = true; }, () => { closeSettled = true; });
      await assert.rejects(fixture.library.getLiveMediaSources(held.item), { status: 503 }); assert.equal(closeSettled, false);
      release.resolve();
      const result = await within(pending, 'held saved source read');
      compare('admitted saved read survives library close', comparable(canonicalSourceObservation(result!)), comparable(canonicalSourceObservation(native!.results[heldIndex].baseSources)));
      await within(closing, 'library saved reader drain'); assert.equal(handlesClosed, 1); await held.assertUnchanged();
      report.heldClose = { handleClosed: handlesClosed, rejectedNewAdmission: true, oldAdmissionCompleted: !fixtureValue(result, "failure") };
    } finally {
      release.resolve(); fixture.library.options.fileSystem = testFileSystem;
      await Promise.allSettled([pending, closing]);
    }
    assert.deepEqual(report.differences, [], 'Every actual native saved-cache consumer and candidate SQL result must agree.');
  } catch (error) { failure = error; }
  finally {
    for (const [name, action] of [['nodeOwnersClosed', () => fixture?.close()], ['protectedInputsUnchanged', () => current?.finish()],
      ['privateInputsRemoved', async () => {
        assert.equal(path.dirname(privateRoot), output); assert.equal(path.basename(privateRoot), 'private-native'); await rm(privateRoot, { recursive: true, force: true });
      }]] satisfies [unknown, unknown][]) try { await action(); report.cleanup[name] = true; } catch (error) { failure ??= error; report.cleanup[name] = false; }
    report.passed = !failure; if (failure) report.error = errorRecord((failure as { nativeException: unknown; name: unknown; status: unknown; statusCode: unknown; message: unknown; stack: unknown; }));
    await writeFile(path.join(output, 'comparison.json'), stringifyNativeJson(report) + '\n');
  }
  if (failure) throw failure;
});
