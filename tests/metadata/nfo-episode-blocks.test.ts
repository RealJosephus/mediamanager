import { fixtureValue } from '../helpers/required-fixture.ts';


import { defaultNfoConfiguration } from '../../plugins/nfo/configuration.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseNfo, parseNfoAsync } from '../../plugins/nfo/parser.js';
import { applyNfoUserDataEntry, type NfoUserDataServices } from '../../plugins/nfo/user-data-import.js';
import { currentXmlReaderFixture, functionalEpisode } from './xml-reader-current-fixture.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
const fixture = await currentXmlReaderFixture(new URL('./fixtures/nfo-episode-blocks/current-profile.json', import.meta.url));
const { input, baseInput, layoutInput } = fixture;
const emptyId = '00000000-0000-0000-0000-000000000000';
const itemId = '20000000-0000-0000-0000-000000000001';
const userId = '10000000-0000-0000-0000-000000000001';

const nullable = (value: unknown) => value ?? null;
const oracleDate = (value: string | Date | null) => {
  if (value == null) return null;
  const [seconds, fraction = ''] = (value instanceof Date ? value.toISOString() : String(value)).replace(' ', 'T').replace(/Z$/u, '').split('.');
  return `${seconds}.${fraction.padEnd(7, '0').slice(0, 7)}Z`;
};
type ImportedData = Awaited<ReturnType<NonNullable<NfoUserDataServices['userData']>['readTransient']>>;
const snapshotUserData = (data: ImportedData) => ({ Played: data.Played, PlayCount: data.PlayCount, lastPlayedDate: oracleDate(data.LastPlayedDate!) });

type EpisodeSample = {
  existingId?: boolean;
  initialProviderIds?: Record<string, string>;
  initialName?: string | null;
  initialOriginalTitle?: string | null;
  initialOverview?: string | null;
  initialSeriesName?: string | null;
  initialIndexNumber?: number | null;
  initialIndexNumberEnd?: number | null;
  initialParentIndexNumber?: number | null;
  initialAirsBeforeEpisodeNumber?: number | null;
  initialAirsAfterSeasonNumber?: number | null;
  initialAirsBeforeSeasonNumber?: number | null;
  cancelBefore?: boolean;
  failUserAt?: number; failDataAt?: number; cancelAfterData?: number; failSaveAt?: number; cancelAfterSave?: number;
};
function createItem(sample: EpisodeSample) {
  return {
    Type: 'Episode', Id: fixtureValue(sample, "existingId") ? itemId : emptyId, ProviderIds: { ...(fixtureValue(sample, "initialProviderIds") ?? {}) },
    ...(fixtureValue(sample, "initialName") == null ? {} : { Name: fixtureValue(sample, "initialName") }),
    ...(fixtureValue(sample, "initialOriginalTitle") == null ? {} : { OriginalTitle: fixtureValue(sample, "initialOriginalTitle") }),
    ...(fixtureValue(sample, "initialOverview") == null ? {} : { Overview: fixtureValue(sample, "initialOverview") }),
    ...(fixtureValue(sample, "initialSeriesName") == null ? {} : { SeriesName: fixtureValue(sample, "initialSeriesName") }),
    ...(fixtureValue(sample, "initialIndexNumber") == null ? {} : { IndexNumber: fixtureValue(sample, "initialIndexNumber") }),
    ...(fixtureValue(sample, "initialIndexNumberEnd") == null ? {} : { IndexNumberEnd: fixtureValue(sample, "initialIndexNumberEnd") }),
    ...(fixtureValue(sample, "initialParentIndexNumber") == null ? {} : { ParentIndexNumber: fixtureValue(sample, "initialParentIndexNumber") }),
    ...(fixtureValue(sample, "initialAirsBeforeEpisodeNumber") == null ? {} : { AirsBeforeEpisodeNumber: fixtureValue(sample, "initialAirsBeforeEpisodeNumber") }),
    ...(fixtureValue(sample, "initialAirsAfterSeasonNumber") == null ? {} : { AirsAfterSeasonNumber: fixtureValue(sample, "initialAirsAfterSeasonNumber") }),
    ...(fixtureValue(sample, "initialAirsBeforeSeasonNumber") == null ? {} : { AirsBeforeSeasonNumber: fixtureValue(sample, "initialAirsBeforeSeasonNumber") }),
  };
}

function projectItem(item: ReturnType<typeof createItem>) {
  const providers = Object.fromEntries(Object.entries(item.ProviderIds ?? {})
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  return {
    id: item.Id ?? emptyId,
    Name: nullable(item.Name), OriginalTitle: nullable(item.OriginalTitle), Overview: nullable(item.Overview),
    IndexNumber: nullable(item.IndexNumber), IndexNumberEnd: nullable(item.IndexNumberEnd),
    ParentIndexNumber: nullable(item.ParentIndexNumber), AirsBeforeEpisodeNumber: nullable(item.AirsBeforeEpisodeNumber),
    AirsAfterSeasonNumber: nullable(item.AirsAfterSeasonNumber), AirsBeforeSeasonNumber: nullable(item.AirsBeforeSeasonNumber),
    SeriesName: nullable(item.SeriesName), ProductionYear: nullable(fixtureValue(item, "ProductionYear")),
    CommunityRating: nullable(fixtureValue(item, "CommunityRating")), CriticRating: nullable(fixtureValue(item, "CriticRating")),
    runTimeTicks: fixtureValue(item, "RunTimeTicks") == null ? null : String(fixtureValue(item, "RunTimeTicks")),
    premiereDate: oracleDate((fixtureValue(item, "PremiereDate") as Date)), endDate: oracleDate((fixtureValue(item, "EndDate") as Date)),
    OfficialRating: nullable(fixtureValue(item, "OfficialRating")), CustomRating: nullable(fixtureValue(item, "CustomRating")), Tagline: nullable(fixtureValue(item, "Tagline")),
    IsLocked: (fixtureValue(item, "IsLocked") as boolean | null | undefined) ?? false, lockedFields: fixtureValue(item, "LockedFields") ?? [], productionLocations: fixtureValue(item, "ProductionLocations") ?? [],
    genres: fixtureValue(item, "Genres") ?? [], studios: fixtureValue(item, "Studios") ?? [], tags: fixtureValue(item, "Tags") ?? [], AspectRatio: nullable(fixtureValue(item, "AspectRatio")),
    Width: (fixtureValue(item, "Width") as number | null | undefined) ?? 0, Height: (fixtureValue(item, "Height") as number | null | undefined) ?? 0, HasSubtitles: (fixtureValue(item, "HasSubtitles") as boolean | null | undefined) ?? false, providers,
  };
}

function projectPerson(person: import('../../plugins/nfo/types.js').NfoPerson) {
  return { Name: person.Name, Type: person.Type, Role: nullable(person.Role), SortOrder: nullable(person.SortOrder), ImageUrl: nullable(person.ImageUrl) };
}

function exceptionDetails(error: { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }) {
  if (!error) return null;
  return { name: error.name, message: error.message, code: error.code, status: error.status, stack: error.stack };
}

async function candidate(sample: EpisodeSample, asynchronous: boolean, file: { filename: string; bytes: unknown; sha256: unknown; }) {
  const text = (await fixture.readNativeInput(file)).toString('utf8');
  const item = createItem(sample), calls: Array<{ action: string; attempt: number; id?: string; itemId?: unknown; value?: { Played: boolean; PlayCount: number; lastPlayedDate: string | null; }; reason?: unknown; tokenCanBeCanceled?: boolean; tokenIsCancellationRequested?: boolean }> = [], committed: Array<{ itemId: unknown; reason: unknown; value: { Played: boolean; PlayCount: number; lastPlayedDate: string | null; } }> = [];
  const data: ImportedData = { Played: false, PlayCount: 0, LastPlayedDate: null };
  const controller = new AbortController();
  if (sample.cancelBefore) controller.abort();
  let result, error = null, hasMetadata = false, userCalls = 0, dataCalls = 0, saves = 0, persisted = null as ReturnType<typeof snapshotUserData> | null;
  const store: NonNullable<NfoUserDataServices['store']> = { run: async callback => callback({ rows: async table => {
    assert.equal(table, 'Users');
    const attempt = ++userCalls;
    calls.push({ action: 'user', attempt, id: userId });
    if (sample.failUserAt === attempt) throw Object.assign(new Error('Injected user lookup failure.'), { code: 'io' });
    return [{ Id: userId }];
  } }) };
  const readData = (entryItem: { Id?: string | null }) => {
    const attempt = ++dataCalls;
    calls.push({ action: 'data', attempt, itemId: entryItem.Id, value: snapshotUserData(data) });
    if (sample.failDataAt === attempt) throw Object.assign(new Error('Injected user-data read failure.'), { code: 'io' });
    if (sample.cancelAfterData === attempt) controller.abort();
  };
  const userData: NonNullable<NfoUserDataServices['userData']> = {
    readTransient: async (_configuredUserId, entryItem) => { readData(entryItem); return data; },
    mutate: async (_configuredUserId, entryItem, mutate, reason) => {
      readData(entryItem);
      mutate(data);
      const attempt = ++saves;
      calls.push({ action: 'save', attempt, itemId: entryItem.Id, reason, tokenCanBeCanceled: false,
        tokenIsCancellationRequested: false, value: snapshotUserData(data) });
      if (sample.failSaveAt === attempt) throw Object.assign(new Error('Injected user-data save failure.'), { code: 'io' });
      persisted = snapshotUserData(data);
      committed.push({ itemId: entryItem.Id, reason, value: persisted });
      if (sample.cancelAfterSave === attempt) controller.abort();
    },
  };
  try {
    const options = { type: 'Episode', item, signal: controller.signal };
    result = asynchronous
      ? await parseNfoAsync(text, { ...options,
        onUserDataImport: entry => applyNfoUserDataEntry(entry, { getConfiguration: () => ({ ...defaultNfoConfiguration(), UserId: userId }), store, userData }) })
      : parseNfo(text, options);
    hasMetadata = true;
  } catch (caught) { error = caught; }
  return {
    exception: exceptionDetails((error as { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; })), hasMetadata, item: projectItem(item),
    people: (result?.People ?? []).map(projectPerson),
    remoteImages: (result?.RemoteImages ?? []).map(image => ({ Url: image.Url, Type: image.Type })),
    localImages: (result?.LocalImageCandidates ?? []).map(image => ({ Path: image.Url, Type: image.Type })),
    calls, userData: { current: snapshotUserData(data), persisted, committed },
  };
}

const core = (result: { exception: null | { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }; hasMetadata: false | true; item: unknown; people: Array<{ Name: unknown; Type: unknown; Role: {} | null; SortOrder: {} | null; ImageUrl: {} | null; }>; remoteImages: Array<{ Url: string; Type: string; }>; localImages: Array<{ Path: string; Type: string; }> }) => ({ exception: result.exception, hasMetadata: result.hasMetadata, item: result.item,
  people: result.people, remoteImages: result.remoteImages, localImages: result.localImages });

test('current Episode reader binds all 56 base cases and 168 layouts to actual Native input files', async () => {
  const { native, report } = await fixture.capture();
  assert.equal(report.nativeExecutionRecorded, true);
  assert.equal(baseInput.length, 56); assert.equal(layoutInput.length, 168);
  assert.equal(native.results.length, 224);
  assert.deepEqual(native.results.map((result: { name: unknown }) => result.name), input.map((sample: { name: unknown }) => sample.name));
  await fixture.compareLayouts();
});
test('current native Episode blocks retain split, merge, failure prefix and side-effect boundaries', async () => {
  const { native } = await fixture.capture();
  const byName = new Map(native.results.map((result: { name: unknown }) => [result.name, result] as const));
  assert.equal((fixtureValue(byName.get('one complete block ignores a trailing partial block'), "item") as Record<string, unknown>).Name, 'Complete');
  assert.equal((fixtureValue(byName.get('three blocks sort and merge in ascending episode order'), "item") as Record<string, unknown>).Name, 'First / Second / Third');
  assert.equal((fixtureValue(byName.get('equal episode numbers retain source order'), "item") as Record<string, unknown>).Name, 'First tie / Second tie');
  assert.equal((fixtureValue(byName.get('missing episode number sorts after numbered blocks'), "item") as Record<string, unknown>).Name, 'Numbered / Missing');
  assert.equal((fixtureValue(byName.get('malformed later complete block aborts the merge without target replay'), "item") as Record<string, unknown>).Name, 'Initial');
  assert.equal((fixtureValue(byName.get('missing winning strings still receive leading merge separators'), "item") as Record<string, unknown>).Name, ' / Second');
  assert.deepEqual((fixtureValue(byName.get('winning provider identifiers are retained'), "item") as Record<string, unknown>).providers, { Imdb: 'tt0000101', Tmdb: '101' });
  assert.deepEqual((fixtureValue(byName.get('additional provider identifiers do not merge'), "item") as Record<string, unknown>).providers, { Tvdb: '303' });
  const collections = byName.get('winner people and remote image survive while additional collections are discarded');
  assert.deepEqual((fixtureValue(collections, "people") as Array<Record<string, unknown>>).map((person) => person.Name), ['Winner Actor']);
  assert.deepEqual((fixtureValue(collections, "remoteImages") as Array<Record<string, unknown>>).map((image) => image.Url), ['https://example.test/winner.jpg']);
  const transient = byName.get('multi block existing item saves only winner after transient passes');
  assert.deepEqual(functionalEpisode((transient as Parameters<typeof functionalEpisode>[0])).saves, [{ itemId, reason: 'Import',
    value: { Played: true, PlayCount: 2, lastPlayedDate: null } }]);
  assert.deepEqual((fixtureValue(transient, "userData") as Record<string, unknown>).committed, functionalEpisode((transient as Parameters<typeof functionalEpisode>[0])).saves);
  assert.deepEqual((fixtureValue(transient, "userData") as Record<string, unknown>).persisted, { Played: true, PlayCount: 2, lastPlayedDate: null });
  const xmlFailure = byName.get('xml failure after temporary userdata keeps its side effect but skips target replay');
  assert.equal((xmlFailure as Record<string, unknown>).hasMetadata, true);
  assert.deepEqual((fixtureValue(xmlFailure, "userData") as Record<string, unknown>).current, { Played: true, PlayCount: 0, lastPlayedDate: null });
  assert.equal((fixtureValue(xmlFailure, "item") as Record<string, unknown>).Name, 'Initial');
  const saveFailure = byName.get('winner save failure preserves its earlier scalar target prefix');
  assert.equal(Boolean((saveFailure as Record<string, unknown>).exception), true);
  assert.equal((fixtureValue(saveFailure, "item") as Record<string, unknown>).Name, 'Winner prefix');
  assert.equal((fixtureValue(saveFailure, "userData") as Record<string, unknown>).persisted, null);
  assert.equal((byName.get('pre cancellation on an empty file is preceded by xml setup') as Record<string, unknown>).exception, null);
  assert.equal((byName.get('pre cancellation on a self closing root sees no interactive child') as Record<string, unknown>).exception, null);
  assert.equal(Boolean((byName.get('pre cancellation on a paired empty root observes the end element') as Record<string, unknown>).exception), true);
  assert.equal((byName.get('malformed setup xml is swallowed before pre cancellation') as Record<string, unknown>).exception, null);
  assert.equal(Boolean((byName.get('pre cancellation in a multi block file stops in the first temporary block') as Record<string, unknown>).exception), true);
  const finalSaveCancellation = byName.get('cancellation after the final winner save is observed before root completion');
  assert.equal(Boolean((finalSaveCancellation as Record<string, unknown>).exception), true);
  assert.deepEqual((fixtureValue(finalSaveCancellation, "userData") as Record<string, unknown>).persisted, { Played: true, PlayCount: 0, lastPlayedDate: null });
});

test('production async Episode reader matches all current Native files and observable side effects', async () => {
  const { native } = await fixture.capture();
  const differences: Array<{ name: unknown; actual: unknown; expected: unknown }> = [], observations = [];
  for (const [index, sample] of input.entries()) {
    const expected = native.results[index], actual = await candidate(sample, true, expected.file);
    const expectedValues = { exception: expected.exception, hasMetadata: expected.hasMetadata, item: expected.item,
      people: expected.people, remoteImages: expected.remoteImages, localImages: expected.localImages,
      calls: expected.calls, userData: expected.userData };
    observations.push({ name: sample.name, file: expected.file, ...actual });
    try { assert.deepEqual(functionalEpisode(actual), functionalEpisode(expectedValues)); }
    catch { differences.push({ name: sample.name, actual, expected: expectedValues }); }
  }
  await fixture.recordCandidate('async', observations);
  if (process.env.MEDIAMANAGER_CAPTURE_NFO_EPISODE_DIFF === '1') {
    process.stdout.write(`NFO_EPISODE_DIFF=${JSON.stringify(differences)}\n`);
  }
  assert.deepEqual(differences, []);
});

test('production sync Episode reader matches current Native values where callbacks do not inject failures', async () => {
  const { native } = await fixture.capture();
  const differences: Array<{ name: unknown; actual: { exception: unknown; hasMetadata: unknown; item: unknown; people: unknown; remoteImages: unknown; localImages: unknown; }; expected: { exception: unknown; hasMetadata: unknown; item: unknown; people: unknown; remoteImages: unknown; localImages: unknown; } }> = [], observations = [];
  for (const [index, sample] of input.entries()) {
    if (sample.asyncOnly) continue;
    const reference = native.results[index];
    const actual = core(await candidate(sample, false, reference.file)), expected = core(reference);
    observations.push({ name: sample.name, file: reference.file, ...actual });
    try { assert.deepEqual(functionalEpisode(actual), functionalEpisode(expected)); }
    catch { differences.push({ name: sample.name, actual, expected }); }
  }
  await fixture.recordCandidate('sync', observations);
  assert.deepEqual(differences, []);
});
