import type { NfoUserDataServices } from '../../plugins/nfo/user-data-import.js';
import { fixtureValue } from '../helpers/required-fixture.ts';
import type { NfoItem, NfoPerson, NfoUserDataItem } from '../../plugins/nfo/types.js';


import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { defaultNfoConfiguration } from '../../plugins/nfo/configuration.js';
import { testFileSystem } from '../storage/plugin-files.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeNativeText } from '../../src/core/native-text.js';
import { parseNfoAsync } from '../../plugins/nfo/parser.js';
import { createNfoPlugin } from '../../plugins/nfo/plugin.js';
import { applyNfoUserDataEntry } from '../../plugins/nfo/user-data-import.js';
import { type NfoTextSample, currentNfoFixture, functionalNfo, nfoInputBytes } from './nfo-current-fixture.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
const fixture = await currentNfoFixture(new URL('./fixtures/nfo-partial-reader/current-profile.json', import.meta.url));
const { input } = fixture;
const emptyId = '00000000-0000-0000-0000-000000000000';
const itemId = '20000000-0000-0000-0000-000000000001';
const userId = '10000000-0000-0000-0000-000000000001';

const nullable = (value: unknown) => value ?? null;
const oracleDate = (value: Date | string | null | undefined) => {
  if (value == null) return null;
  const [seconds, fraction = ''] = (value instanceof Date ? value.toISOString() : String(value)).replace(' ', 'T').replace(/Z$/, '').split('.');
  return `${seconds}.${fraction.padEnd(7, '0').slice(0, 7)}Z`;
};
const snapshotUserData = (data: { Played: boolean; PlayCount: number; LastPlayedDate: null; }) => ({ Played: data.Played, PlayCount: data.PlayCount, lastPlayedDate: oracleDate(data.LastPlayedDate) });

function projectItem(item: NfoItem, sample: Pick<NfoTextSample, 'type'>) {
  const video = ['Movie', 'Video', 'MusicVideo', 'Episode'].includes(sample.type);
  return {
    runtimeType: sample.type === 'SeriesSeason' ? 'Season' : sample.type,
    id: item.Id ?? emptyId,
    Name: nullable(item.Name),
    OriginalTitle: nullable(item.OriginalTitle),
    Overview: nullable(item.Overview),
    IndexNumber: nullable(item.IndexNumber),
    indexNumberEnd: sample.type === 'Episode' ? nullable(item.IndexNumberEnd) : null,
    ParentIndexNumber: nullable(item.ParentIndexNumber),
    ProductionYear: nullable(item.ProductionYear),
    CommunityRating: nullable(item.CommunityRating),
    CriticRating: nullable(item.CriticRating),
    runTimeTicks: item.RunTimeTicks == null ? null : String(item.RunTimeTicks),
    PreferredMetadataLanguage: nullable(item.PreferredMetadataLanguage),
    PreferredMetadataCountryCode: nullable(item.PreferredMetadataCountryCode),
    providers: Object.fromEntries(Object.entries(item.ProviderIds ?? {}).sort(([left], [right]) => left.localeCompare(right))),
    collectionName: sample.type === 'Movie' ? nullable(item.TmdbCollectionName) : null,
    seriesName: sample.type === 'Episode' ? nullable(item.SeriesName) : null,
    width: video ? item.Width ?? 0 : null,
    height: video ? item.Height ?? 0 : null,
    hasSubtitles: video ? item.HasSubtitles ?? false : null,
    artists: sample.type === 'MusicVideo' ? item.Artists ?? [] : null,
    album: sample.type === 'MusicVideo' ? nullable(item.Album) : null,
  };
}

function projectPerson(person: NfoPerson) {
  return { Name: person.Name, Type: person.Type, Role: nullable(person.Role), SortOrder: nullable(person.SortOrder), ImageUrl: nullable(person.ImageUrl) };
}

async function candidateResult(sample: NfoTextSample) {
  const type = sample.type === 'SeriesSeason' ? 'Season' : sample.type;
  const item: NfoItem = { Type: type, ProviderIds: {}, Id: sample.existingId ? itemId : emptyId,
    ...(sample.initialName == null ? {} : { Name: sample.initialName }),
    ...(sample.indexNumber == null ? {} : { IndexNumber: sample.indexNumber }) };
  const calls: Array<{ action: string; id?: string; value?: { Played: boolean; PlayCount: number; lastPlayedDate: string | null; }; attempt?: number; reason?: unknown }> = [];
  const data = { Played: false, PlayCount: 0, LastPlayedDate: null };
  let persisted = null as ReturnType<typeof snapshotUserData> | null, result: Awaited<ReturnType<typeof parseNfoAsync>> | undefined, error = null, hasMetadata = false, attempts = 0;
  const cancellation = new AbortController();
  const store: NonNullable<NfoUserDataServices['store']> = { run: async callback => callback({ rows: async table => {
    assert.equal(table, 'Users'); calls.push({ action: 'user', id: userId }); return [{ Id: userId }];
  } }) };
  const userData = {
    readTransient: async () => { calls.push({ action: 'data', value: snapshotUserData(data) }); return data; },
    mutate: async <Value>(_requestedUserId: unknown, _entryItem: unknown, mutate: (arg: { Played: boolean; PlayCount: number; LastPlayedDate: null; }) => unknown, reason: Value) => {
      calls.push({ action: 'data', value: snapshotUserData(data) });
      mutate(data); attempts++;
      calls.push({ action: 'save', attempt: attempts, reason, value: snapshotUserData(data) });
      if (sample.failSaveAt === attempts) throw new Error('Injected candidate user-data failure.');
      persisted = snapshotUserData(data);
      if (sample.cancelAfterSave === attempts) cancellation.abort();
    }
  };
  try {
    result = await parseNfoAsync(decodeNativeText(nfoInputBytes(sample)), {
      type, item, seriesSeason: sample.type === 'SeriesSeason', signal: cancellation.signal,
      onUserDataImport: entry => applyNfoUserDataEntry(entry, { getConfiguration: () => ({ ...defaultNfoConfiguration(), UserId: userId }), store, userData })
    });
    hasMetadata = true;
  } catch (caught) { error = caught; hasMetadata = false; }
  return {
    exception: error ? { name: failureProperty(error, 'name'), message: failureProperty(error, 'message') } : null, hasMetadata, item: projectItem(item, sample),
    people: (result?.People ?? []).map(projectPerson),
    remoteImages: (result?.RemoteImages ?? []).map(image => ({ Url: image.Url, Type: image.Type })),
    localImages: (result?.LocalImageCandidates ?? []).map(image => ({ Path: image.Url, Type: image.Type })),
    calls, userData: { current: snapshotUserData(data), persisted }
  };
}

function differencePaths(actual: unknown, expected: unknown, path = ''): string[] {
  if (Object.is(actual, expected)) return [];
  if (actual == null || expected == null || typeof actual !== 'object' || typeof expected !== 'object') return [path || '/'];
  if (Array.isArray(actual) !== Array.isArray(expected)) return [path || '/'];
  const keys = Array.isArray(actual) && Array.isArray(expected)
    ? Array.from({ length: Math.max(actual.length, expected.length) }, (_, index) => String(index))
    : [...new Set([...Object.keys(actual), ...Object.keys(expected)])].sort();
  return keys.flatMap(key => differencePaths((actual as Record<string, unknown>)[key], (expected as Record<string, unknown>)[key], `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`));
}

test('current partial NFO reader binds all 41 real input files to this run’s designated Native', async () => {
  const { native, report } = await fixture.capture();
  assert.equal(report.nativeExecutionRecorded, true);
  assert.equal(input.length, 41); assert.equal(native.results.length, input.length);
  assert.deepEqual(native.results.map((result: { name: unknown }) => result.name), input.map(sample => sample.name));
});

test('current Native partial NFO reader exposes error convergence, prefix commits and user-data order', async () => {
  const { native } = await fixture.capture();
  const byName = new Map(native.results.map((result: { name: unknown }) => [result.name, result] as const));
  for (const name of ['movie malformed xml is swallowed', 'video malformed xml is swallowed', 'music video malformed xml is swallowed',
    'series malformed xml is swallowed', 'series season malformed xml is swallowed', 'episode malformed xml is swallowed']) {
    assert.equal((byName.get(name) as Record<string, unknown>).exception, null, name); assert.equal((byName.get(name) as Record<string, unknown>).hasMetadata, true, name);
  }
  for (const name of ['season malformed xml propagates', 'album malformed xml propagates', 'artist malformed xml propagates']) {
    assert.ok((byName.get(name) as Record<string, unknown>).exception, name); assert.equal((byName.get(name) as Record<string, unknown>).hasMetadata, false, name);
  }
  assert.equal((fixtureValue(byName.get('scalar commits prior title but not final plot'), "item") as Record<string, unknown>).Name, 'Before');
  assert.equal((fixtureValue(byName.get('scalar commits prior title but not final plot'), "item") as Record<string, unknown>).Overview, null);
  assert.equal(fixtureValue(byName.get('complete actor and remote image commit before truncation'), "people", "length"), 1);
  assert.equal(fixtureValue(byName.get('partial actor is not committed'), "people", "length"), 0);
  assert.deepEqual((fixtureValue(byName.get('id attributes commit before content and imdb'), "item") as Record<string, unknown>).providers, { Tmdb: '101', Tvdb: '202' });
  assert.equal((fixtureValue(byName.get('numeric surrogate reference reaches title'), "item") as Record<string, unknown>).Name, 'Before\ufffdAfter');
  assert.equal((fixtureValue(byName.get('numeric soh reference reaches title'), "item") as Record<string, unknown>).Name, 'Before\u0001After');
  assert.equal((fixtureValue(byName.get('numeric nul reference reaches title'), "item") as Record<string, unknown>).Name, 'Before\0After');
  assert.equal((fixtureValue(byName.get('literal nul is rejected'), "item") as Record<string, unknown>).Name, null);
  assert.equal((fixtureValue(byName.get('malformed utf8 uses replacement fallback'), "item") as Record<string, unknown>).Name, 'Before�(After');
  for (const [name, title] of [['utf8 bom is detected', 'UTF8 中文'], ['utf16 little endian bom is detected', 'UTF16LE 中文'],
    ['utf16 big endian bom is detected', 'UTF16BE 中文'], ['utf32 little endian bom is detected', 'UTF32LE 中文'],
    ['utf32 big endian bom is detected', 'UTF32BE 中文']] satisfies [unknown, unknown][]) assert.equal((fixtureValue(byName.get(name), "item") as Record<string, unknown>).Name, title, name);
  assert.equal((fixtureValue(byName.get('utf16 without bom is treated as utf8'), "item") as Record<string, unknown>).Name, null);
  assert.equal((fixtureValue(byName.get('xml declaration does not reinterpret decoded text'), "item") as Record<string, unknown>).Name, 'Declaration');
  assert.deepEqual((fixtureValue(byName.get('movie trailing provider urls are parsed before body'), "item") as Record<string, unknown>).providers,
    { Imdb: 'tt12345678', Tmdb: '30287' });
  assert.equal((fixtureValue(byName.get('episode one complete block ignores trailing partial block'), "item") as Record<string, unknown>).Name, 'Complete');
  assert.equal((fixtureValue(byName.get('episode bad later complete block aborts all merge'), "item") as Record<string, unknown>).Name, 'Initial');
  assert.equal((fixtureValue(byName.get('episode complete blocks sort then merge'), "item") as Record<string, unknown>).Name, 'First / Second');
  const cancelled = byName.get('cancellation after first userdata save stops before second node');
  assert.ok((cancelled as Record<string, unknown>).exception);
  assert.deepEqual((fixtureValue(cancelled, "calls") as Array<Record<string, unknown>>).map((call) => call.action), ['user', 'data', 'save']);
  const failed = byName.get('second userdata save failure preserves first successful call');
  assert.ok((failed as Record<string, unknown>).exception); assert.equal((fixtureValue(failed, "calls") as Array<Record<string, unknown>>).filter((call) => call.action === 'save').length, 2);
  assert.deepEqual((fixtureValue(failed, "userData") as Record<string, unknown>).persisted, { Played: true, PlayCount: 0, lastPlayedDate: null });
  const empty = byName.get('empty item id mutates cached userdata but does not save');
  assert.equal((fixtureValue(empty, "calls") as Array<Record<string, unknown>>).some((call) => call.action === 'save'), false);
  assert.deepEqual((fixtureValue(empty, "userData") as Record<string, unknown>).current, { Played: true, PlayCount: 2, lastPlayedDate: '2025-01-02T03:04:05.0000000Z' });
  const sequential = byName.get('existing item id saves userdata sequentially with none token');
  assert.deepEqual((fixtureValue(sequential, "calls") as Array<Record<string, unknown>>).map((call) => call.action), ['user', 'data', 'save', 'user', 'data', 'save', 'user', 'data', 'save']);
});

test('production partial NFO reader matches current Native values, failure prefixes and user-data effects', async () => {
  const { native } = await fixture.capture();
  const report: Array<{ name: unknown; paths: unknown }> = [] as { name: string; paths: string[]; }[], observations = [];
  for (const [index, sample] of input.entries()) {
    const expected = native.results[index];
    const actual = await candidateResult(sample);
    observations.push({ name: sample.name, ...actual });
    const paths = differencePaths(functionalNfo(actual), functionalNfo(expected));
    if (paths.length) report.push({ name: sample.name, paths });
  }
  await fixture.recordCandidate('reader', observations);
  if (process.env.MEDIAMANAGER_CAPTURE_NFO_READER_DIFF === '1') process.stdout.write(`NFO_READER_DIFF=${JSON.stringify(report)}\n`);
  assert.deepEqual(report, []);
});

test('production NFO provider performs transient user-data reads without saving its zero-id result', async () => {
  const xml = '<movie><watched>true</watched><playcount>2</playcount></movie>';
  const vfs = {
    stat: async (path: unknown) => path === '/media/item.nfo' ? { kind: 'file' as const } : Promise.reject(Object.assign(new Error('missing'), { code: 'not-found' })),
    openRead: async () => ({ version: null, stream: (async function* () { yield Buffer.from(xml); })(), close: async () => {} }),
  };
  const calls: string[] = [], data = { Played: false, PlayCount: 0, LastPlayedDate: null };
  const store: NonNullable<NfoUserDataServices['store']> = { run: async callback => callback({ rows: async () => { calls.push('user'); return [{ Id: userId }]; } }) };
  const userData = {
    readTransient: async (_configuredUserId: unknown, entryItem: NfoUserDataItem) => {
      assert.equal(entryItem.Id, emptyId); calls.push('data'); return data;
    },
    mutate: async () => assert.fail('BaseNfoProvider must not save user data for its new zero-id result')
  };
  const plugin = createNfoPlugin({fileSystem: testFileSystem,  vfs: testDouble<NonNullable<NonNullable<Parameters<typeof createNfoPlugin>[0]>["vfs"]>>(vfs), getConfiguration: () => ({ ...defaultNfoConfiguration(), UserId: userId }), store, userData });
  const result = await plugin.getMetadata({ Type: 'Video', Path: '/media/item.mkv', Id: itemId });
  assert.deepEqual(calls, ['user', 'data', 'user', 'data']);
  assert.deepEqual(data, { Played: true, PlayCount: 2, LastPlayedDate: null });
  assert.equal(result.HasMetadata, true);
  const provider = plugin.providers.find(entry => entry.id === 'VideoNfoProvider');
  assert.ok(provider?.kind === 'local' && provider.applySideEffects);
  assert.deepEqual(await provider.applySideEffects(result, { store, userData }), { applied: 0, ignored: 2 });
  assert.deepEqual(calls, ['user', 'data', 'user', 'data']);
});
