import { fixtureArray, fixtureField, fixtureObject, fixtureString, fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import type { PostgresRow } from '../../src/database/postgres-contracts.js';

import { failureProperty } from '../../src/core/operation-failure.js';
import type { NativeItemRow } from '../../src/database/postgres-item-query-contracts.js';

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { createTestRuntime } from '../helpers/runtime.ts';
import { parseLosslessJson } from '../../src/core/json.js';
import { tableDefinition } from '../../src/database/model.js';
import { dateText, idKey } from '../../src/library/records.js';
import { audioNormalizationTaskId } from '../../src/tasks/audio-normalization-task.js';
import { chapterImagesTaskId } from '../../src/tasks/chapter-images-task.js';
import { deleteTranscodeFilesTaskId } from '../../src/tasks/maintenance-tasks.js';
import { ScheduledTaskFileStore } from '../../src/tasks/scheduled-task-store.js';
import { trickplayImagesTaskId } from '../../src/tasks/trickplay-images-task.js';
import { nativeGuid } from '../../src/users/native.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { errorObservation } from '../helpers/error-observation.ts';

const inputFile = new URL('./fixtures/post-scan-composition/input.json', import.meta.url);
const cancellationInputFile = new URL('./fixtures/post-scan-composition/cancellation-input.json', import.meta.url);
const musicInputFile = new URL('./fixtures/post-scan-composition/music-input.json', import.meta.url);
const cleanupInputFile = new URL('./fixtures/post-scan-composition/cleanup-input.json', import.meta.url);
const hash = (value: NonSharedBuffer | Buffer<ArrayBuffer>) => createHash('sha256').update(value).digest('hex');
const itemColumns = tableDefinition('BaseItems').columns;
const ordinaryByNameTypes = ['Genre', 'Studio'].map(name => 'MediaBrowser.Controller.Entities.' + name);
const artistType = 'MediaBrowser.Controller.Entities.Audio.MusicArtist';
const musicGenreType = 'MediaBrowser.Controller.Entities.Audio.MusicGenre';
const playlistType = 'MediaBrowser.Controller.Playlists.Playlist';
const failureValue = (error: unknown): unknown => {
  if (error == null || typeof error !== 'object') return error;
  if (Array.isArray(error)) return error.map(failureValue);
  const keys = new Set([...Object.getOwnPropertyNames(error),
    ...['message', 'code', 'status', 'statusCode', 'signal', 'reason', 'cause', 'errors', 'name', 'stack'].filter(key => key in error)]);
  return Object.fromEntries([...keys].filter(key => !(error instanceof Error && ['name', 'stack'].includes(key)))
    .map(key => [key, failureValue((error as Record<string, unknown>)[key])]));
};
const diagnosticFailure = (error: unknown) => ({ value: errorObservation(error), raw: inspect(error, { depth: null, maxArrayLength: null }) });

function rewrite(value: unknown, root: string): unknown {
  if (Array.isArray(value)) return value.map(entry => rewrite(entry, root));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, rewrite(entry, root)]));
  if (typeof value === 'bigint') { assert.ok(Number.isSafeInteger(Number(value))); return Number(value); }
  if (typeof value !== 'string') return value;
  const text = value.replaceAll(root, '$PROGRAM').replaceAll(root.replaceAll('\\', '/'), '$PROGRAM');
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(text)) return idKey(text);
  return text.replaceAll('\\', '/');
}

type NativeScanItem = Pick<NativeItemRow, 'Id' | 'Type' | 'Name' | 'Path' | 'DateLastRefreshed' | 'Artists' | 'AlbumArtists' | 'Genres' | 'RunTimeTicks'> & PostgresRow;
type NativeScanRows = Record<string, PostgresRow[]> & {
  BaseItems: NativeScanItem[];
  ItemValues: (PostgresRow & { ItemValueId: string; Type: number; Value: string; CleanValue: string })[];
};
interface NativeFile { path: string; bytes: number; sha256: string; content: string }
interface NativeTrace {
  action: string;
  ordinal: number;
  detail?: {
    item?: { id: string; type: string; Name: string | null };
    items?: { id: string; type: string; Name: string | null }[];
    ids?: string[];
    sql?: { result: NativeScanRows };
    channel?: string;
    cancelled?: boolean;
  };
}
interface NativeScanSample extends Record<string, unknown> {
  Name: string;
  programRoot: string;
  fixtureIds: string[];
  orphanValueId: string;
  seed: { Genre: string; Studio: string; DeadStudio: string };
  discovered: unknown;
  instantiated: unknown;
  providerControls: unknown;
  Cancel: unknown;
  Cleanup: unknown;
  before: { sql: { result: NativeScanRows }; files: NativeFile[] };
  observation: {
    Sql: { result: NativeScanRows };
    Trace: NativeTrace[];
    MetadataServiceTypes: unknown;
    Exception: unknown;
    ExceptionMessage?: string | null;
    ScanRunning: boolean;
  };
  startedAt: string;
  completedAt: string;
  release: unknown;
  files: NativeFile[];
  createdDirectories: { path: string; exists: boolean }[];
}
interface ComparisonClock {
  root: string;
  initialIds: ReadonlySet<string>;
  byNameTypes: string[];
  start: number;
  end: number;
  expandPath?: (value: string) => string;
}
function rowsForComparison(rows: readonly (NativeItemRow | NativeScanItem)[], {
  root, initialIds, byNameTypes, start, end, expandPath = value => value,
}: ComparisonClock) {
  return rows.filter((row) => initialIds.has(idKey(row.Id)) || byNameTypes.includes(row.Type)).map((row) => {
    const created = !initialIds.has(idKey(row.Id));
    return Object.fromEntries(itemColumns.map(column => {
      let value = fixtureField(row, column.name);
      if (value == null) return [column.name, null];
      if (column.name === 'Data') {
        const data = fixtureObject(parseLosslessJson(fixtureString(row, 'Data')));
        const saved = fixtureField(row, 'DateLastSaved');
        if (created && data.DateLastSaved != null && saved != null) {
          assert.equal(dateText(data.DateLastSaved), dateText(saved));
          data.DateLastSaved = '$SAVE_CLOCK';
        }
        value = data;
      } else if (column.clrType.includes('DateTime')) {
        const text = requireFixture(dateText(value), column.name);
        value = text;
        if (created && !text.startsWith('0001-01-01')
          && ['DateCreated', 'DateModified', 'DateLastSaved', 'DateLastRefreshed'].includes(column.name)) {
          const instant = Date.parse(text);
          assert.ok(instant >= start - 1000 && instant <= end + 1000, `${column.name} must belong to this actual operation: ${value}`);
          value = '$' + column.name.toUpperCase() + '_CLOCK';
        }
      } else if (column.name === 'Path') value = expandPath(fixtureString(value));
      else if (column.clrType.replace('?', '') === 'bool') value = Boolean(value);
      return [column.name, rewrite(value, root)];
    }));
  }).sort((left, right) => fixtureString(left, 'Id').localeCompare(fixtureString(right, 'Id')));
}

async function stateFiles(root: string) {
  const result: Array<{ path: string; bytes: number; sha256: string; content: string }> = [] as { path: string; bytes: number; sha256: string; content: string; }[];
  const visit = async (directory: string) => {
    let entries: import('node:fs').Dirent<string>[];
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      const filename = path.join(directory, entry.name);
      assert.equal(entry.isSymbolicLink(), false, 'The isolated fixture must not introduce symbolic links.');
      if (entry.isDirectory()) await visit(filename);
      else if (entry.isFile()) {
        const bytes = await readFile(filename);
        result.push({ path: path.relative(root, filename).replaceAll('\\', '/'), bytes: bytes.length, sha256: hash(bytes), content: bytes.toString('base64') });
      }
    }
  };
  await visit(path.join(root, 'metadata')); await visit(path.join(root, 'data'));
  return result.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

async function compareComposition(t: import('node:test').TestContext, scenarioFile: URL) {
  const inputBytes = await readFile(scenarioFile), scenario = JSON.parse(inputBytes.toString('utf8'))[0];
  const cancelling = scenario.Cancel?.Channel === 'metadata-before';
  const cleaning = scenario.Cleanup != null;
  const relationNames = ['ItemValues', 'ItemValuesMap', ...(cleaning ? ['AncestorIds', 'LinkedChildren'] : [])];
  const music = scenario.Seed.Music;
  const artistNames = [...new Set(music?.Tracks.flatMap((track: { Artists: unknown; AlbumArtists: unknown }) => [...(track.Artists as unknown[]), ...(track.AlbumArtists as unknown[])]) ?? [])];
  const musicGenreNames = [...new Set(music?.Tracks.flatMap((track: { Genres: unknown }) => track.Genres) ?? [])];
  const byNameTypes = [...ordinaryByNameTypes, ...(music ? [artistType, musicGenreType] : [])];
  const refreshedTypes = [...(cleaning ? [] : cancelling ? ordinaryByNameTypes.slice(0, 1) : ordinaryByNameTypes),
    ...artistNames.map(() => artistType), ...musicGenreNames.map(() => musicGenreType)];
  assert.ok(process.env.MEDIAMANAGER_JELLYFIN_DLL, 'The actual composition requires the current native Jellyfin assembly directory.');
  await access(process.env.MEDIAMANAGER_JELLYFIN_DLL);
  const output = path.join(validationOutputRoot(), 'post-scan-composition-' + (cancelling ? 'cancel-' : music ? 'music-' : cleaning ? 'cleanup-' : '') + randomUUID());
  const recording = await recordOracle({ project: 'tests/library/fixtures/post-scan-composition/Oracle.csproj', output,
    args: [fileURLToPath(scenarioFile), '{output}/native.json', '{output}/cases'] });
  assert.equal(recording.passed, true);
  const nativeBytes = await readFile(path.join(output, 'native.json'));
  const native = parseLosslessJson(nativeBytes.toString('utf8'));
  assert.equal((native! as Record<string, unknown>).inputSha256, hash(inputBytes));
  assert.equal(fixtureValue(native!, "results", "length"), 1);
  const recordedOutput = recording.outputs.find(file => path.basename(file.filename) === 'native.json');
  assert.equal(recordedOutput!.sha256, hash(nativeBytes));
  assert.ok((fixtureValue(native!, "assemblies") as Array<Record<string, unknown>>).some((assembly) => assembly.name === 'jellyfin' && assembly.sha256 === recording.jellyfinDll!.sha256),
    'The helper actually loads the Jellyfin assembly supplied by this CI build.');

  const sample = fixtureObject(fixtureArray(native, 'results')[0]) as NativeScanSample;
  const before = sample.before.sql.result, expected = sample.observation.Sql.result;
  t.diagnostic(JSON.stringify({ name: 'native-post-scan-pipeline', discovered: sample.discovered,
    instantiated: sample.instantiated, metadataServiceTypes: sample.observation.MetadataServiceTypes,
    logs: sample.observation.Trace.filter(event => event.action === 'log') },
  (_, value) => typeof value === 'bigint' ? JSON.rawJSON(String(value)) : value));
  assert.deepEqual(sample.providerControls, { metadataProviders: [], imageProviders: [], metadataSavers: [] });
  assert.deepEqual(sample.Cancel, scenario.Cancel ?? null);
  assert.deepEqual(sample.Cleanup, scenario.Cleanup ?? null);
  if (cancelling) assert.ok(sample.observation.Exception,
    sample.observation.ExceptionMessage ?? 'The actual metadata service must propagate its cancellation.');
  else assert.equal(sample.observation.Exception, null, sample.observation.ExceptionMessage ?? undefined);
  assert.equal(sample.observation.ScanRunning, false);
  assert.deepEqual(sample.release, { completed: true, resources: ['scheduler', 'provider', 'plugins', 'services', 'cache-and-tokens'] });
  assert.deepEqual(sample.observation.Trace.filter(event => event.action === 'metadata-completed' && byNameTypes.includes(fixtureString(event, 'detail', 'item', 'type')))
    .map(event => fixtureString(event, 'detail', 'item', 'type')).sort(), refreshedTypes.sort(),
  'Only successfully refreshed by-name items complete their real metadata service.');
  assert.ok(sample.before.files.length >= 6, 'Native cleanup starts with real source, internal and extracted marker files.');
  if (cancelling) {
    const requests = sample.observation.Trace.filter(event => event.action === 'cancel-request');
    assert.equal(requests.length, 1);
    assert.equal(fixtureValue(requests[0], 'detail', 'channel'), 'metadata-before');
    assert.equal(fixtureValue(requests[0], 'detail', 'item', 'type'), byNameTypes[1]);
    const cancelled = sample.observation.Trace.filter(event => event.action === 'metadata-cancelled');
    assert.equal(cancelled.length, 1);
    assert.equal(fixtureValue(cancelled[0], 'detail', 'cancelled'), true);
    assert.equal(fixtureValue(cancelled[0], 'detail', 'item', 'type'), byNameTypes[1]);
    assert.equal(sample.observation.Trace.some(event => event.action.startsWith('inherited-cleanup-')), false);
    assert.deepEqual(sample.observation.Trace.filter(event => ['monitor-Stop', 'monitor-Start'].includes(event.action))
      .map(event => event.action), ['monitor-Stop', 'monitor-Start']);
    assert.ok(sample.files.length > 0 && sample.files.length < sample.before.files.length,
      'Genre cleanup commits before cancellation leaves the Studio cleanup files intact.');
    assert.ok(sample.files.every((file: { path: unknown; sha256: unknown }) => sample.before.files.some((before: { path: unknown; sha256: unknown }) => before.path === file.path && before.sha256 === file.sha256)));
    const studio = expected.BaseItems.find((row: { Type: string; Name: unknown }) => row.Type === byNameTypes[1] && row.Name === sample.seed.Studio);
    assert.ok(studio, 'GetStudio commits the new entity before the refresh sees cancellation.');
    assert.ok(studio.DateLastRefreshed == null || dateText(studio.DateLastRefreshed)!.startsWith('0001-01-01'));
    const studioCreation = sample.observation.Trace.find(event => event.action === 'save-committed'
      && event.detail?.items?.some(item => item.type === byNameTypes[1] && item.Name === sample.seed.Studio));
    assert.ok(studioCreation && studioCreation.ordinal < requests[0].ordinal);
    assert.equal(requireFixture(studioCreation.detail?.sql, 'native Studio SQL snapshot').result.ItemValues.some((row: { ItemValueId: unknown }) => idKey(row.ItemValueId) === idKey(sample.orphanValueId)), false,
      'The earlier Genre deletion has already removed the orphan before the Studio cancellation.');
  } else if (!cleaning) assert.deepEqual(sample.files, [], 'The native operation deletes every seeded cleanup marker.');
  assert.equal(sample.createdDirectories.length, cleaning ? 0 : 2 + artistNames.length + musicGenreNames.length);
  assert.ok(sample.createdDirectories.every((entry: { exists: unknown }) => entry.exists));
  assert.ok(before.ItemValues.some((row: { ItemValueId: unknown }) => idKey(row.ItemValueId) === idKey(sample.orphanValueId)));
  assert.equal(expected.ItemValues.some((row: { ItemValueId: unknown }) => idKey(row.ItemValueId) === idKey(sample.orphanValueId)), false,
    'The completed native operation removes the seeded orphan value.');
  assert.deepEqual(expected.BaseItems.filter((row: { Type: string }) => byNameTypes.includes(row.Type)).map((row: { Name: unknown }) => row.Name).sort(),
    (cleaning ? [] : [sample.seed.Genre, sample.seed.Studio, ...artistNames, ...musicGenreNames, ...(cancelling ? [sample.seed.DeadStudio] : [])]).sort());
  let cleanupItems: { present: ReturnType<typeof idKey>; missing: ReturnType<typeof idKey> } | undefined, nativeCleanupBoundary: NativeScanRows | undefined;
  if (cleaning) {
    const present = before.BaseItems.find((row: { Type: string; Name: unknown }) => row.Type === playlistType && row.Name === scenario.Cleanup.PresentPlaylist);
    const missing = before.BaseItems.find((row: { Type: string; Name: unknown }) => row.Type === playlistType && row.Name === scenario.Cleanup.MissingPlaylist);
    assert.ok(present && missing);
    cleanupItems = { present: idKey(present.Id), missing: idKey(missing.Id) };
    const boundaries = sample.observation.Trace.filter(event => event.action === 'before-database-cleanup');
    assert.equal(boundaries.length, 1);
    const boundary = boundaries[0], entering = requireFixture(boundary.detail?.sql, 'native cleanup entry SQL snapshot').result;
    nativeCleanupBoundary = entering;
    assert.ok(entering.ItemValues.some((row: { ItemValueId: unknown }) => idKey(row.ItemValueId) === idKey(sample.orphanValueId)),
      'The orphan survives until the actual database-cleanup boundary.');
    assert.ok(entering.BaseItems.some((row: { Id: unknown }) => idKey(row.Id) === cleanupItems!.missing),
      'The missing file Playlist still exists when database cleanup begins.');
    assert.equal(sample.observation.Trace.some(event => event.action === 'removed' && event.ordinal < boundary.ordinal), false);
    const deletions = sample.observation.Trace.filter(event => event.action === 'delete-begin');
    assert.equal(deletions.length, 1);
    assert.deepEqual(requireFixture(deletions[0].detail?.ids, 'native cleanup deletion IDs').map(idKey), [cleanupItems.missing]);
    assert.ok(deletions[0].ordinal > boundary.ordinal);
    assert.equal(requireFixture(deletions[0].detail?.sql, 'native cleanup deletion snapshot').result.ItemValues.some((row: { ItemValueId: unknown }) => idKey(row.ItemValueId) === idKey(sample.orphanValueId)), false,
      'CleanDatabase commits its orphan-value transaction before ordinary Playlist deletion.');
    assert.ok(requireFixture(deletions[0].detail?.sql, 'native cleanup deletion snapshot').result.BaseItems.some((row: { Id: unknown }) => idKey(row.Id) === cleanupItems!.missing));
    assert.deepEqual(expected.BaseItems.filter((row: { Type: string }) => row.Type === playlistType).map((row: { Id: unknown }) => idKey(row.Id)), [cleanupItems.present]);
    const presentPath = path.relative(sample.programRoot, fixtureString(present, 'Path')).replaceAll('\\', '/');
    const presentFile = sample.before.files.find((file: { path: string }) => file.path === presentPath);
    assert.ok(presentFile);
    assert.ok(sample.files.some((file: { path: string; sha256: unknown }) => file.path === presentPath && file.sha256 === presentFile.sha256));
    assert.ok(sample.files.length > 0 && sample.files.length < sample.before.files.length);
    assert.ok(sample.files.every((file: { path: unknown; sha256: unknown }) => sample.before.files.some((original: { path: unknown; sha256: unknown }) => original.path === file.path && original.sha256 === file.sha256)));
  }
  if (music) {
    const initialAudio = before.BaseItems.filter((row: { Type: string }) => row.Type === 'MediaBrowser.Controller.Entities.Audio.Audio');
    const byName = (left: { Name: unknown }, right: { Name: unknown }) => { const a = fixtureString(left, 'Name'), b = fixtureString(right, 'Name'); return a < b ? -1 : a > b ? 1 : 0; };
    assert.deepEqual(initialAudio.map(row => ({ Name: row.Name, Artists: fixtureString(row, 'Artists').split('|'), AlbumArtists: fixtureString(row, 'AlbumArtists').split('|'),
      Genres: fixtureString(row, 'Genres').split('|'), RunTimeTicks: Number(row.RunTimeTicks) })).sort(byName), [...music.Tracks].sort(byName),
    'Audio children come from actual native persistence, with both artist-name relation kinds.');
    const musicGenreBegin = sample.observation.Trace.find(event => event.detail?.item?.type === musicGenreType
      || event.detail?.items?.some((item) => item.type === musicGenreType));
    assert.ok(musicGenreBegin, 'The native scan performs real MusicGenre item work.');
    for (const name of artistNames) {
      const artist = expected.BaseItems.find((row: { Type: string; Name: unknown }) => row.Type === artistType && row.Name === name);
      const tracks = music.Tracks.filter((track: { Artists: { includes: (arg: unknown) => unknown }; AlbumArtists: { includes: (arg: unknown) => unknown } }) => track.Artists.includes(name) || track.AlbumArtists.includes(name));
      assert.equal(BigInt(requireFixture(artist?.RunTimeTicks, 'native Artist duration')), tracks.reduce((sum: bigint, track: { RunTimeTicks: string | number | bigint | boolean }) => sum + BigInt(track.RunTimeTicks), 0n));
      assert.deepEqual(fixtureString(artist, 'Genres').split('|').sort(), [...new Set(tracks.flatMap((track: { Genres: unknown }) => track.Genres))].sort());
      assert.ok(dateText(artist?.DateLastRefreshed) && !dateText(artist?.DateLastRefreshed)!.startsWith('0001-01-01'));
      const refresh = sample.observation.Trace.find(event => event.action === 'metadata-completed'
        && idKey(fixtureValue(event, 'detail', 'item', 'id')) === idKey(artist?.Id));
      assert.ok(refresh && refresh.ordinal < musicGenreBegin.ordinal, 'Actual Artist refresh commits before MusicGenre item work begins.');
    }
    assert.deepEqual(expected.BaseItems.filter((row: { Type: string }) => row.Type === ordinaryByNameTypes[0]).map((row: { Name: unknown }) => row.Name), [sample.seed.Genre],
      'Music-only category names must not be turned into ordinary Genre entities.');
    const deadArtist = before.BaseItems.find((row: { Type: string; Name: unknown }) => row.Type === artistType && row.Name === music.DeadArtist);
    assert.ok(deadArtist);
    const artistSourceMarker = path.relative(sample.programRoot, path.join(fixtureString(deadArtist, 'Path'), 'source.txt')).replaceAll('\\', '/');
    assert.ok(sample.before.files.some((file: { path: string }) => file.path === artistSourceMarker), 'The dead Artist starts with a real source marker.');
    assert.equal(expected.BaseItems.some((row: { Id: unknown }) => idKey(row.Id) === idKey(deadArtist.Id)), false);
    assert.ok(sample.observation.Trace.some(event => event.action === 'removed' && idKey(fixtureValue(event, 'detail', 'item', 'id')) === idKey(deadArtist.Id)));
  }

  const programRoot = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-post-scan-'));
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, runtime: Awaited<ReturnType<typeof createTestRuntime>>;
  t.after(async () => {
    const errors = [], released: Array<string> = [];
    for (const [name, close] of [['runtime', () => runtime?.close()], ['database', () => dropPostgresTestDatabase(database)], ['program-root', async () => {
      assert.equal(path.dirname(path.resolve(programRoot)), path.resolve(os.tmpdir()));
      assert.ok(path.basename(programRoot).startsWith('mediamanager-post-scan-'));
      await rm(programRoot, { recursive: true, force: true });
    }]] satisfies [unknown, unknown][]) try { await close(); released.push(name); } catch (error) { errors.push(error); }
    await writeFile(path.join(output, 'cleanup.json'), JSON.stringify({ completed: errors.length === 0, released,
      databaseClosed: database?.closed ?? null, errors: errors.map(diagnosticFailure) }, null, 2) + '\n', { flag: 'wx' });
    if (errors.length) throw new AggregateError(errors, 'Post-scan composition cleanup failed.', { cause: errors[0] });
  });
  database = await createPostgresTestDatabase(null, 'post_scan', { max: 1 });
  const errors: Array<{ value: unknown; raw: string; }> = [] as { value: unknown; raw: string; }[], events: Array<{ action: string; id: string; name: unknown }> = [] as { action: string; id: string; name: unknown; }[], started: Array<{ ordinal: number; name: string; }> = [] as { ordinal: number; name: string; }[], completed: Array<{ ordinal: number; name: string; }> = [] as { ordinal: number; name: string; }[], metadata: string[] = [], metadataBegins: Array<{ id: string; completed: string[] }> = [] as { id: string; completed: string[]; }[], monitor: string[] = [], cancelRequests: Array<{ id: string; channel: string }> = [] as { id: string; channel: string; }[];
  const controller = new AbortController();
  const configurationDirectoryPath = path.join(programRoot, 'config');
  // The Native oracle invokes the post-scan pipeline without independent media schedules.
  for (const taskId of [audioNormalizationTaskId, chapterImagesTaskId, trickplayImagesTaskId, deleteTranscodeFilesTaskId]) {
    const store = new ScheduledTaskFileStore({ taskId, programDataPath: programRoot, configurationDirectoryPath });
    try { await store.saveTriggers([]); }
    finally { await store.close(); }
  }
  runtime = await createTestRuntime({ database, programDataPath: programRoot,
    configurationDirectoryPath, serverId: 'post-scan-composition',
    configuration: { UICulture: 'en-US', MetadataCountryCode: 'US', IsStartupWizardCompleted: true,
      EnableCaseSensitiveItemIds: true, EnableNormalizedItemByNameIds: true, LibraryScanFanoutConcurrency: 1 },
    onError: error => errors.push(diagnosticFailure(error)) });
  // Match the native host's explicit empty provider/saver lists through the
  // actual plugin lifecycle. Keep storage plugins and their application mounts.
  const storageTypes = runtime.plugins.entries('storage').map(extension => extension.type).sort();
  for (const id of ['nfo', 'tmdb']) await runtime.plugins.setEnabled(id, false);
  // This oracle host explicitly supplies no custom providers. The separate
  // CollectionPoster runtime test exercises this builtin with real artwork.
  runtime.metadata!.registry.unregister('builtin-collection-folder-images');
  const refreshedItemTypes = new Set(['AggregateFolder', 'UserRootFolder', 'CollectionFolder', 'Folder',
    ...byNameTypes.map(type => type.split('.').at(-1))]);
  const providerControls = {
    plugins: runtime.plugins.list().map(({ id, enabled, status, extensions }) => ({ id, enabled, status, extensions })),
    storageTypes: runtime.plugins.entries('storage').map(extension => extension.type).sort(),
    externalMetadataPlugins: runtime.plugins.entries('metadata').map(extension => extension.id),
    relevantProviders: runtime.metadata!.registry.plugins().flatMap((extension) => extension.providers)
      .filter((provider) => ['local', 'remote', 'custom', 'image', 'saver'].includes(provider.kind)
        && provider.itemTypes.some((type) => type === '*' || refreshedItemTypes.has(type)))
      .map(({ id, kind, itemTypes }) => ({ id, kind, itemTypes }))
  };
  await writeFile(path.join(output, 'provider-controls.json'), JSON.stringify(providerControls, null, 2) + '\n', { flag: 'wx' });
  assert.ok(providerControls.storageTypes.includes('local'));
  assert.deepEqual(providerControls.storageTypes, storageTypes, 'Disabling metadata plugins preserves actual application storage.');
  assert.deepEqual(providerControls.externalMetadataPlugins, []);
  assert.deepEqual(providerControls.relevantProviders, [], 'The candidate has the same empty external provider/image/saver controls as native.');
  const initialIds = new Set(sample.fixtureIds.map(idKey));
  const relevantRelations = (name: string, rows: Array<import('../../src/database/postgres-contracts.js').PostgresRow>) => name === 'AncestorIds' ? rows.filter((row) => initialIds.has(idKey(row.ItemId)))
    : name === 'LinkedChildren' ? rows.filter((row) => initialIds.has(idKey(row.ParentId)) || initialIds.has(idKey(row.ChildId))) : rows;
  for (const row of [...before.BaseItems, ...expected.BaseItems]) assert.deepEqual(Object.keys(row).sort(), itemColumns.map(column => column.name).sort());
  const rebase = (value: unknown) => typeof value === 'string' ? value.replaceAll(sample.programRoot, programRoot)
    .replaceAll(JSON.stringify(sample.programRoot).slice(1, -1), JSON.stringify(programRoot).slice(1, -1)) : value;
  await runtime.store.transaction(async db => {
    for (const row of before.BaseItems.filter((row: { Id: unknown }) => initialIds.has(idKey(row.Id)))) {
      await db.insert('BaseItems', Object.fromEntries(itemColumns.map(column => {
        let value = rebase(row[column.name]);
        if (value != null && column.clrType.includes('Guid')) value = nativeGuid(value);
        return [column.name, value];
      })));
    }
    for (const name of relationNames) for (const row of relevantRelations(name, before[name])) {
      await db.insert(name, Object.fromEntries(tableDefinition(name).columns.map(column => {
        const value = row[column.name];
        return [column.name, value != null && column.clrType.includes('Guid') ? nativeGuid(value) : value];
      })));
    }
  });
  for (const file of sample.before.files) {
    const filename = path.resolve(programRoot, file.path), relative = path.relative(programRoot, filename);
    assert.ok(relative && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
    assert.ok(file.path.startsWith('metadata/') || file.path.startsWith('data/'));
    const bytes = Buffer.from(file.content, 'base64'); assert.equal(hash(bytes), file.sha256);
    await mkdir(path.dirname(filename), { recursive: true }); await writeFile(filename, bytes, { flag: 'wx' });
  }
  assert.deepEqual(await stateFiles(programRoot), rewrite(sample.before.files, sample.programRoot));
  for (const [name, action] of [['ItemAdded', 'added'], ['ItemRemoved', 'removed']] as const) runtime.library.on<typeof name>(name, ({ Item }) => {
    if (initialIds.has(idKey(Item.Id)) || typeof Item.NativeType === 'string' && byNameTypes.includes(Item.NativeType)) events.push({ action, id: idKey(Item.Id), name: Item.Name });
  });
  const tasks = runtime.libraryScanLifecycle!.postScanTasks;
  let cleanupBoundary: { started: { ordinal: number; name: string; }[]; completed: { ordinal: number; name: string; }[]; BaseItems: Awaited<Promise<NativeItemRow[]>>; ItemValues: Awaited<Promise<{ ItemValueId: string; Type: number; Value: string; CleanValue: string; }[]>> } | undefined;
  const deletionBoundaries: Array<{ id: string; BaseItems: NativeItemRow[]; ItemValues: Array<{ ItemValueId: string; Type: number; Value: string; CleanValue: string; }> }> = [] as { id: string; BaseItems: NativeItemRow[]; ItemValues: { ItemValueId: string; Type: number; Value: string; CleanValue: string; }[]; }[];
  if (cleaning) {
    const runCleanup = runtime.cleanDatabasePostScanTask!.run.bind(runtime.cleanDatabasePostScanTask);
    runtime.cleanDatabasePostScanTask!.run = async options => {
      cleanupBoundary = { started: [...started], completed: [...completed],
        BaseItems: await database.rows('BaseItems'), ItemValues: await database.rows('ItemValues') };
      return runCleanup(options);
    };
  }
  let taskOrdinal = 0;
  for (const task of tasks) {
    const run = task!.run.bind(task);
    task!.run = async options => {
      const observation = { ordinal: ++taskOrdinal, name: task!.constructor.name };
      started.push(observation);
      const result = await run(options); completed.push(observation); return result;
    };
  }
  if (cleaning) {
    const remove = runtime.itemDeletion!.deleteItem.bind(runtime.itemDeletion);
    runtime.itemDeletion!.deleteItem = async (item, ...args) => {
      deletionBoundaries.push({ id: idKey(item!.Id), BaseItems: await database.rows('BaseItems'), ItemValues: await database.rows('ItemValues') });
      return remove(item, ...args);
    };
  }
  for (const method of (['stop', 'start'] as const)) {
    const call = runtime.libraryMonitor![method].bind(runtime.libraryMonitor);
    runtime.libraryMonitor![method] = async (...args) => { const result = await call(...args); monitor.push(method); return result; };
  }
  let inheritedCleanup = 0;
  const inherited = runtime.libraryScanHost!.updateInheritedValues.bind(runtime.libraryScanHost);
  runtime.libraryScanHost!.updateInheritedValues = async (...args) => { inheritedCleanup++; return inherited(...args); };
  const refresh = runtime.metadataScanner!.refreshItem.bind(runtime.metadataScanner);
  runtime.metadataScanner!.refreshItem = async (reference, options) => {
    const id = idKey(typeof reference === 'string' ? reference : reference.Id);
    metadataBegins.push({ id, completed: [...metadata] });
    if (cancelling && events.some(event => event.action === 'added' && event.id === id && event.name === sample.seed.Studio)) {
      assert.equal(options!.signal?.aborted, false);
      cancelRequests.push({ id, channel: 'metadata-before' });
      controller.abort(Object.assign(new Error('Controlled post-scan cancellation'), { code: 'controlled-post-scan-cancellation' }));
      assert.equal(options!.signal.aborted, true); assert.equal(options!.signal.reason?.code, controller.signal.reason.code);
    }
    // Forward even after abort: the real refresh lifecycle decides the outcome.
    const result = await refresh(reference, options); metadata.push(id); return result;
  };
  const refreshLive = runtime.metadataScanner!.refreshLiveItem.bind(runtime.metadataScanner);
  runtime.metadataScanner!.refreshLiveItem = async (item, options) => {
    const id = idKey(item.Id);
    metadataBegins.push({ id, completed: [...metadata] });
    assert.equal(options!.signal?.aborted, controller.signal.aborted);
    if (cancelling && events.some(event => event.action === 'added' && event.id === id && event.name === sample.seed.Studio)) {
      cancelRequests.push({ id, channel: 'metadata-before' });
      controller.abort(Object.assign(new Error('Controlled post-scan cancellation'), { code: 'controlled-post-scan-cancellation' }));
      assert.equal(options!.signal.aborted, true); assert.equal(options!.signal.reason?.code, controller.signal.reason.code);
    }
    // Forward even after abort: the real refresh lifecycle decides the outcome.
    const result = await refreshLive(item, options); metadata.push(idKey(item.Id)); return result;
  };
  const scanDiagnosticStart = errors.length;
  const start = Date.now();
  let failed = false, failure;
  try { await runtime.libraryScanLifecycle!.run({ signal: controller.signal }); } catch (error) { failed = true; failure = error; }
  const end = Date.now();
  const rows = await database.rows('BaseItems'), values = await database.rows('ItemValues'), maps = await database.rows('ItemValuesMap');
  const initialRelations = { ItemValues: values, ItemValuesMap: maps };
  const relations: typeof initialRelations & { [key: string]: import('../../src/database/postgres-contracts.js').PostgresRow[] } = initialRelations;
  for (const name of relationNames.slice(2)) relations[name] = await database.rows(name);
  const files = await stateFiles(programRoot);
  const temporaryTables = (await database.client.query(`SELECT relname FROM pg_class WHERE relnamespace = pg_my_temp_schema() ORDER BY relname`)).rows;
  await writeFile(path.join(output, 'candidate.json'), JSON.stringify({ startedAt: new Date(start).toISOString(), completedAt: new Date(end).toISOString(),
    programRoot, providerControls, started, completed, events, metadata, metadataBegins, monitor, cancelRequests, inheritedCleanup, temporaryTables,
    cleanupBoundary, deletionBoundaries,
    errors, scanDiagnosticStart, failureOccurred: failed, failureReason: failed ? diagnosticFailure(failure) : null,
    failure: failureProperty(failure, 'stack') ?? null, failureName: failureProperty(failure, 'name') ?? null, sql: { BaseItems: rows, ...relations },
    files, nativeSha256: hash(nativeBytes), record: path.join(output, 'record.json') },
  (_, value) => typeof value === 'bigint' ? JSON.rawJSON(String(value)) : value, 2) + '\n', { flag: 'wx' });
  t.diagnostic(JSON.stringify({ name: 'candidate-post-scan-pipeline', started, completed, metadataBegins,
    monitor, cancelRequests, inheritedCleanup, errors, failureOccurred: failed,
    failureReason: failed ? diagnosticFailure(failure) : null, failure: failureProperty(failure, 'stack') ?? null }));
  if (cancelling) {
    assert.equal(controller.signal.aborted, true);
    assert.equal(failed, true);
    assert.deepEqual(failureValue((failure as unknown[])), failureValue(controller.signal.reason));
    assert.equal(cancelRequests.length, 1);
    assert.equal(inheritedCleanup, 0);
    assert.deepEqual(temporaryTables, [], 'Cancelled by-name SQL snapshots must be released before the only pooled connection is reused.');
    assert.deepEqual(monitor, ['stop', 'start'], 'Cancellation still completes the scan monitor finally block.');
  } else {
    assert.equal(failed, false, inspect(failure, { depth: null }));
    assert.equal(inheritedCleanup, 1);
    assert.deepEqual(temporaryTables, [], 'Successful post-scan SQL snapshots must be released before the only pooled connection is reused.');
    assert.deepEqual(monitor, ['stop', 'start']);
  }
  assert.equal(runtime.libraryScanLifecycle!.isScanRunning, false);
  if (cleaning) {
    assert.ok(cleanupBoundary && nativeCleanupBoundary, 'Both runtimes enter the actual database-cleanup service.');
    assert.deepEqual(rowsForComparison(cleanupBoundary.BaseItems, { root: programRoot, initialIds, byNameTypes,
      start, end, expandPath: runtime.library.options.expandPath }),
    rowsForComparison(nativeCleanupBoundary.BaseItems, { root: sample.programRoot, initialIds, byNameTypes,
      start: Date.parse(sample.startedAt), end: Date.parse(sample.completedAt) }),
    'Every persistent column of the fixture entities matches at the real cleanup entry.');
    const valuesAtEntry = (rows: Array<{ ItemValueId: string; Type: number; Value: string; CleanValue: string; }>, root: string) => rows.map((row) => Object.fromEntries(tableDefinition('ItemValues').columns
      .map(column => [column.name, rewrite(row[column.name as keyof typeof row], root)])))
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
    assert.deepEqual(valuesAtEntry(cleanupBoundary.ItemValues, programRoot),
      valuesAtEntry(nativeCleanupBoundary.ItemValues, sample.programRoot), 'All item values match before database cleanup.');
    assert.ok(cleanupBoundary.ItemValues.some((row) => idKey(row.ItemValueId) === idKey(sample.orphanValueId)));
    assert.ok(cleanupBoundary.BaseItems.some((row) => idKey(row.Id) === cleanupItems!.missing));
    assert.equal(deletionBoundaries.length, 1);
    assert.equal(deletionBoundaries[0].id, cleanupItems!.missing);
    assert.ok(deletionBoundaries[0].BaseItems.some(row => idKey(row.Id) === cleanupItems!.missing));
    assert.equal(deletionBoundaries[0].ItemValues.some(row => idKey(row.ItemValueId) === idKey(sample.orphanValueId)), false);
  }
  const actual = rowsForComparison(rows, { root: programRoot, initialIds, byNameTypes, start, end, expandPath: runtime.library.options.expandPath });
  const wanted = rowsForComparison(expected.BaseItems, { root: sample.programRoot, initialIds, byNameTypes,
    start: Date.parse(sample.startedAt), end: Date.parse(sample.completedAt) });
  assert.deepEqual(actual, wanted, 'All persistent columns of the source and by-name entities match the current native operation.');
  const order = (rows: unknown[]) => rows.sort((left: unknown, right: unknown) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  for (const name of relationNames) {
    const normalize = (rows: import('../../src/database/postgres-contracts.js').PostgresRow[], root: string) => order(relevantRelations(name, rows).map((row) => Object.fromEntries(tableDefinition(name).columns.map(column =>
      [column.name, rewrite((row[column.name] as string), root)]))));
    assert.deepEqual(normalize(relations[name], programRoot), normalize(expected[name], sample.programRoot), name);
  }
  const nativeEvents = sample.observation.Trace.filter(event => ['added', 'removed'].includes(event.action)
    && (initialIds.has(idKey(fixtureValue(event, 'detail', 'item', 'id'))) || byNameTypes.includes(fixtureString(event, 'detail', 'item', 'type'))))
    .map(event => ({ action: event.action, id: idKey(fixtureValue(event, 'detail', 'item', 'id')), name: fixtureValue(event, 'detail', 'item', 'Name') }));
  assert.deepEqual(events, nativeEvents);
  const nativeRefreshed = sample.observation.Trace.filter(event => event.action === 'metadata-completed' && byNameTypes.includes(fixtureString(event, 'detail', 'item', 'type')))
    .map(event => idKey(fixtureValue(event, 'detail', 'item', 'id'))).sort();
  assert.deepEqual(metadata.filter(id => rows.some(row => idKey(row.Id) === id && byNameTypes.includes(row.Type))).sort(), nativeRefreshed,
    'Successful metadata refreshes match the native committed prefix.');
  if (music) {
    const artistIds = expected.BaseItems.filter((row: { Type: string }) => row.Type === artistType).map((row: { Id: unknown }) => idKey(row.Id));
    const genreIds = expected.BaseItems.filter((row: { Type: string }) => row.Type === musicGenreType).map((row: { Id: unknown }) => idKey(row.Id));
    const genreBegins = metadataBegins.filter(entry => genreIds.includes(entry.id));
    assert.deepEqual([...new Set(genreBegins.map(entry => entry.id))].sort(), [...genreIds].sort());
    for (const entry of genreBegins) for (const id of artistIds) assert.ok(entry.completed.includes(id),
      'All real Artist refreshes complete before MusicGenre metadata begins.');
  }
  assert.deepEqual(files, rewrite(sample.files, sample.programRoot));
  for (const entry of sample.createdDirectories) assert.equal((await stat(path.join(programRoot, entry.path))).isDirectory(), entry.exists);
  assert.equal(runtime.libraryScanner!.capabilities.completeLibraryScan, true, 'The configured runtime admits the production library scan.');
  await writeFile(path.join(output, 'comparison.json'), JSON.stringify({ passed: true, scope: sample.Name,
    cancelled: cancelling, rows: actual, nativeSha256: hash(nativeBytes), candidate: 'candidate.json', cleanup: 'cleanup.json' }, null, 2) + '\n', { flag: 'wx' });
}

const options = { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 300000 };
test('postgres: current native global scan creates and cleans nonempty by-name state', options,
  t => compareComposition(t, inputFile));
test('postgres: cancelling the real Studio refresh preserves the committed post-scan prefix and releases resources', options,
  t => compareComposition(t, cancellationInputFile));
test('postgres: native Artist child aggregation and MusicGenres persist inside the real post-scan pipeline', options,
  t => compareComposition(t, musicInputFile));
test('postgres: the eighth native task removes orphan values and missing file Playlists after seven non-deleting tasks', options,
  t => compareComposition(t, cleanupInputFile));
