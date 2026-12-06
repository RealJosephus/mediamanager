import { fixtureValue } from '../../../helpers/required-fixture.ts';
import type { PostgresRuntimeTables } from '../../../../src/database/postgres-contracts.js';
import type { PostgresDatabase } from '../../../../src/database/postgres.js';
import { readNativeRows } from '../../../../src/database/native-table-reader.js';

import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../../../src/core/operation-failure.js';
import type { PathLike } from 'node:fs';
import { listeningPort } from '../../../helpers/listening-port.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, rename, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SqliteDatabase } from '../../../../src/database/sqlite.js';
import { nativeModel } from '../../../../src/database/model.js';
import { databaseDigest, getNativeEnvelope } from '../../../../src/migration/database-transfer.js';
import { nativeGuid } from '../../../../src/users/native.js';
import { readXml, child, textOf, escapeXml } from '../../../../src/core/xml.js';
import { validationExecutable } from '../../../../tools/validation/paths.ts';
import { describeFile } from '../../../../tools/validation/inventory.ts';
import { prepareFrozenVideo } from '../../../helpers/frozen-av.ts';

export const sha = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
export const idKey = (value: unknown) => String(value).replaceAll('-', '').toLowerCase();
export const databaseFilename = (root: string) => path.join(root, 'data/data/jellyfin.db');
export const inputBytes = await readFile(new URL('./input.json', import.meta.url));
export const input: typeof import('./input.json') = JSON.parse(inputBytes.toString('utf8'));
export const unusedPort = () => new Promise<ReturnType<typeof listeningPort>>((resolve, reject) => {
  const server = createServer();
  server.once('error', reject).listen(0, '127.0.0.1', () => {
    const port = listeningPort(server);
    server.close(error => error ? reject(error) : resolve(port));
  });
});
export const portAvailable = (port: number | undefined) => new Promise<boolean>(resolve => {
  const server = createServer();
  server.once('error', () => resolve(false)).listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
});
export function ownedPath(root: string, filename: string | Buffer<ArrayBuffer | SharedArrayBuffer> | URL) {
  const resolved = path.resolve((filename as string)), relative = path.relative(path.resolve(root), resolved);
  assert.ok(relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
  return resolved;
}
export async function fileSnapshot(filename: PathLike) {
  const info = await lstat(filename);
  assert.ok(info.isFile() && !info.isSymbolicLink(), 'The fixture must use ordinary private files.');
  const bytes = await readFile(filename);
  return { bytes: bytes.length, sha256: sha(bytes) };
}
export async function stoppedDatabase(filename: string | Buffer<ArrayBuffer | SharedArrayBuffer> | URL) {
  await fileSnapshot(filename);
  for (const suffix of ['-wal', '-journal']) {
    try { assert.equal((await fileSnapshot(filename + suffix)).bytes, 0, 'A transfer cannot omit pending journal bytes.'); }
    catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
  }
}
export function removeSyntheticPreparation(instanceRoot: string) {
  const database = new SqliteDatabase(databaseFilename(instanceRoot), { requireMigrationHistory: true });
  try {
    const [movie] = database.rows('BaseItems', { where: { Id: '22222222-2222-2222-2222-222222222222' } });
    const [folder] = database.rows('BaseItems', { where: { Id: '11111111-1111-1111-1111-111111111111' } });
    assert.equal(movie.Path, 'Z:\\SyntheticMedia\\feature.mkv'); assert.equal(folder.Path, 'Z:\\SyntheticMedia');
    assert.equal(idKey(movie.ParentId), idKey(folder.Id));
    database.transaction(() => { database.delete('BaseItems', { Id: movie.Id }); database.delete('BaseItems', { Id: folder.Id }); });
    return { beforeFirstPrivateBoot: true, removed: [movie, folder] };
  } finally { database.close(); }
}
export async function completeSnapshot(database: SqliteDatabase | import('../../../../src/database/postgres.js').PostgresDatabase ) {
  const envelope = await getNativeEnvelope(database), tables = await databaseDigest(database);
  assert.deepEqual(tables.map(table => table.name), nativeModel.tables.map(table => table.name));
  if (database.dialect === 'sqlite') {
    assert.deepEqual(database.schema.tables.map((table) => table.name).sort(),
      [...nativeModel.tables.map(table => table.name), '__EFMigrationsHistory', '__EFMigrationsLock'].sort());
    assert.deepEqual(database.database.prepare('SELECT * FROM "__EFMigrationsLock"').all(), []);
  }
  return { tables, migrationHistory: envelope.history.map(row => ({ ...row })),
    sqliteSequence: envelope.sqliteSequence.map(row => ({ ...row })),
    nativeSchemaFingerprint: envelope.fingerprint };
}
export async function prepareMedia(root: string, { signal }: { signal?: AbortSignal } = {}) {
  signal?.throwIfAborted();
  const directory = ownedPath(root, path.join(root, 'media'));
  await mkdir(directory);
  const executables = await Promise.all([validationExecutable('ffmpeg'), validationExecutable('ffprobe')].map(filename => describeFile(filename)));
  const copied = await prepareFrozenVideo(root, { name: 'source', includeAudio: true, signal });
  signal?.throwIfAborted();
  const source = ownedPath(root, copied.filename);
  const seriesPath = path.join(directory, input.series.directory);
  const initialSeries = { ...input.series, type: 'Series' as const, path: seriesPath, nfo: path.join(seriesPath, 'tvshow.nfo') };
  const series: typeof initialSeries & { number?: never; seasonNumber?: never; parent?: never } = initialSeries;
  const seasons = input.seasons.map(season => ({ ...season, type: 'Season' as const, parent: series.key,
    path: path.join(seriesPath, season.directory), nfo: path.join(seriesPath, season.directory, 'season.nfo') }));
  const episode = <FixtureValue extends { season: string; filename: string }>(entry: FixtureValue) => {
    const season = seasons.find(value => value.key === entry.season);
    const filename = path.join(season!.path, entry.filename);
    return { ...entry, type: 'Episode' as const, parent: season!.key, seasonNumber: season!.number,
      path: filename, nfo: filename.replace(/\.mkv$/u, '.nfo') };
  };
  return { root: directory, source, file: await fileSnapshot(source), sourceBytesBase64: (await readFile(source)).toString('base64'),
    packetCopy: copied.evidence, probe: copied.probe, executables,
    definitions: [series, ...seasons, ...input.episodes.map(episode)], continued: episode(input.continuedEpisode) };
}
function nfoFor(entry: { type: string; name?: string; overview?: string; tvdb?: unknown; number?: number | string; seasonNumber?: number | string; key?: string; }) {
  const element = (name: string, value: string) => `<${name}>${escapeXml(value)}</${name}>`;
  const root = { Series: 'tvshow', Season: 'season', Episode: 'episodedetails' }[entry.type];
  return '<?xml version="1.0" encoding="utf-8"?>\n<' + root + '>\n'
    + element('title', entry.name!) + element('plot', entry.overview!) + element('genre', input.genre) + element('tag', input.tag)
    + (entry.type === 'Series' ? `<uniqueid type="Tvdb">${escapeXml(entry.tvdb)}</uniqueid>` + element('displayorder', 'aired') : '')
    + (entry.type === 'Season' ? element('seasonnumber', (entry.number as string)) : '')
    + (entry.type === 'Episode' ? element('season', (entry.seasonNumber as string)) + element('episode', (entry.number as string))
      + element('showtitle', input.series.name) : '')
    + `<exchangeExtension marker="${entry.key}">${escapeXml(input.unknownNfoText)}</exchangeExtension>`
    + '\n</' + root + '>\n';
}
export async function materialize(media: Awaited<ReturnType<typeof prepareMedia>>, continuation = false) {
  const entries = continuation ? [media.continued] : media.definitions;
  for (const entry of entries) {
    if (entry.type !== 'Episode') await mkdir(entry.path);
    else await copyFile(media.source, entry.path, constants.COPYFILE_EXCL);
    await writeFile(entry.nfo, nfoFor(entry), { flag: 'wx' });
  }
}
export async function captureDeclaredFiles(media: Awaited<ReturnType<typeof prepareMedia>>) {
  const result: Array<{ key: unknown; path: string; source: null | Awaited<ReturnType<typeof fileSnapshot>>; nfo: { sourceBytesBase64: string; bytes: number; sha256: string; path: string; } }> = [];
  for (const entry of media.definitions) {
    const source = entry.type === 'Episode' ? await fileSnapshot(entry.path) : null;
    if (source) assert.deepEqual(source, media.file, 'Native controls must retain every complete media source.');
    const filename = ownedPath(media.root, entry.nfo), snapshot = await fileSnapshot(filename), bytes = await readFile(filename);
    result.push({ key: fixtureValue(entry, "key"), path: entry.path, source,
      nfo: { path: filename, ...snapshot, sourceBytesBase64: bytes.toString('base64') } });
  }
  return result;
}
export async function restoreDeclaredNfoInputs(media: Awaited<ReturnType<typeof prepareMedia>>, originals: Array<{ key: unknown ; path: string; nfo: { sourceBytesBase64: ArrayBuffer | SharedArrayBuffer | { valueOf(): ArrayBufferLike; } | string; bytes: number; sha256: ReturnType<typeof sha> }; }>) {
  assert.deepEqual(originals.map((entry) => entry.key), media.definitions.map((entry) => fixtureValue(entry, "key")));
  const restored: Array<{ key: unknown; filename: string; before: Awaited<ReturnType<typeof fileSnapshot>>; restored: Awaited<ReturnType<typeof fileSnapshot>> }> = [];
  for (const [index, entry] of media.definitions.entries()) {
    const original = originals[index], filename = ownedPath(media.root, entry.nfo);
    assert.equal(original.path, entry.path);
    const bytes = Buffer.from((original.nfo.sourceBytesBase64 as string), 'base64');
    assert.equal(bytes.length, original.nfo.bytes); assert.equal(sha(bytes), original.nfo.sha256);
    const before = await fileSnapshot(filename);
    await writeFile(filename, bytes);
    const after = await fileSnapshot(filename);
    assert.deepEqual(after, { bytes: original.nfo.bytes, sha256: original.nfo.sha256 });
    restored.push({ key: fixtureValue(entry, "key"), filename, before, restored: after });
  }
  return restored;
}
export async function assertFiles(media: Awaited<ReturnType<typeof prepareMedia>>, { continued = false, overviews = {} }: { continued?: boolean; overviews?: {} } = {}) {
  const entries = continued ? [...media.definitions, media.continued] : media.definitions, result: Array<{ key: unknown; path: string; source: null | Awaited<ReturnType<typeof fileSnapshot>>; nfo: { bytes: number; sha256: string; sourceBytesBase64: string }; semantic: { root: string; title: undefined | string; overview: undefined | string; extension: { attributes: import('../../../../src/core/xml.js').XmlAttributes; text: string } } }> = [];
  for (const entry of entries) {
    const file = entry.type === 'Episode' ? await fileSnapshot(entry.path) : null;
    if (file) assert.deepEqual(file, media.file, 'Every real Episode must retain its complete source bytes.');
    const nfoBytes = await readFile(entry.nfo), document = readXml(nfoBytes.toString('utf8'));
    const extension = child(document, 'exchangeExtension');
    assert.equal(textOf(document, 'title'), fixtureValue(entry, "name"));
    assert.equal(textOf(document, 'plot'), (overviews as Record<string, unknown>)[fixtureValue(entry, "key")] ?? fixtureValue(entry, "overview"));
    assert.equal(extension?.attributes.marker, fixtureValue(entry, "key")); assert.equal(extension?.text, input.unknownNfoText);
    if (entry.type === 'Season') assert.equal(textOf(document, 'seasonnumber'), String(fixtureValue(entry, "number")));
    if (entry.type === 'Episode') {
      assert.equal(textOf(document, 'season'), String(fixtureValue(entry, "seasonNumber")));
      assert.equal(textOf(document, 'episode'), String(fixtureValue(entry, "number")));
    }
    result.push({ key: fixtureValue(entry, "key"), path: entry.path, source: file, nfo: { bytes: nfoBytes.length, sha256: sha(nfoBytes),
      sourceBytesBase64: nfoBytes.toString('base64') },
      semantic: { root: document.name, title: textOf(document, 'title'), overview: textOf(document, 'plot'),
        extension: { attributes: extension.attributes, text: extension.text } } });
  }
  return result;
}
// A declared external metadata edit exercises Native's reader on the actual
// Node-saved XML. It changes one payload, without regenerating its structure.
export async function changeNodeNfoForNative(media: Awaited<ReturnType<typeof prepareMedia>>) {
  const entry = media.definitions.find((value) => fixtureValue(value, "key") === 'episode1');
  const before = await readFile(entry!.nfo, 'utf8');
  assert.equal(textOf(readXml(before), 'plot'), input.nodeOverview);
  const old = '<plot>' + escapeXml(input.nodeOverview) + '</plot>';
  assert.equal(before.split(old).length, 2);
  const after = before.replace(old, '<plot>' + escapeXml(input.nativeReadOverview) + '</plot>');
  await writeFile(entry!.nfo, after);
  // Native's public local-metadata monitor ignores changes within one minute
  // of its own save. Declare a later input timestamp, without changing clocks.
  const timestamp = new Date(Date.now() + 120000);
  await utimes(entry!.nfo, timestamp, timestamp);
  return { key: fixtureValue(entry, "key"), beforeSha256: sha(before), afterSha256: sha(after),
    declaredEdit: 'plot text only', declaredLastWriteUtc: timestamp.toISOString() };
}
export async function assertPersisted(database: SqliteDatabase | PostgresDatabase, media: Awaited<ReturnType<typeof prepareMedia>>, ids: Record<string, string>, continued = false) {
  const result: { key: string; row: PostgresRuntimeTables['BaseItems']; ancestors: PostgresRuntimeTables['AncestorIds'][]; streams: PostgresRuntimeTables['MediaStreamInfos'][] }[] = [];
  for (const entry of continued ? [...media.definitions, media.continued] : media.definitions) {
    const [row] = await readNativeRows(database, 'BaseItems', { where: { Id: nativeGuid(ids[entry.key]) } });
    assert.ok(row); assert.equal(row.Type, 'MediaBrowser.Controller.Entities.TV.' + entry.type);
    assert.equal(row.Path, entry.path); assert.equal(row.Name, entry.name);
    if (entry.parent) assert.equal(idKey(row.ParentId), ids[entry.parent]);
    if (entry.type !== 'Series') {
      assert.equal(idKey(row.SeriesId), ids.series); assert.equal(row.IndexNumber, fixtureValue(entry, "number"));
    }
    const ancestors = await readNativeRows(database, 'AncestorIds', { where: { ItemId: row.Id } });
    assert.ok(ancestors.length > 0);
    let streams: PostgresRuntimeTables['MediaStreamInfos'][] = [];
    if (entry.type === 'Episode') {
      assert.equal(idKey(row.SeasonId), ids[entry.parent]); assert.equal(row.ParentIndexNumber, fixtureValue(entry, "seasonNumber"));
      streams = await readNativeRows(database, 'MediaStreamInfos', { where: { ItemId: row.Id } });
      assert.ok(streams.some((value: { StreamType: number }) => value.StreamType === 0)); assert.ok(streams.some((value: { StreamType: number }) => value.StreamType === 1));
    }
    result.push({ key: entry.key, row, ancestors, streams });
  }
  return result;
}
export async function configureStorage(root: string) {
  const style = process.platform === 'win32' ? 'windows' : 'posix', caseSensitive = style === 'posix';
  const ancestors = path.join(root, 'empty-ancestors'); await mkdir(ancestors);
  const mountContract = { mounts: [{ mountId: 'tv-exchange', identityRoot: root, accessRoot: '/tv-exchange',
    pathStyle: style, caseSensitive, returnPolicy: 'required' }] };
  const storage = { instances: [{ id: 'tv-exchange', type: 'local', config: { root, writable: true } },
    { id: 'empty-ancestors', type: 'local', config: { root: ancestors, writable: false } }],
  mounts: [{ path: '/tv-exchange', instanceId: 'tv-exchange', capabilities: {
    create: true, replace: true, mkdir: true, delete: true, rename: true, atomicReplace: true } },
  { path: '/known-ignore-ancestors', instanceId: 'empty-ancestors', capabilities: {} }],
  prefixes: [{ identityRoot: root, accessRoot: '/tv-exchange', style, caseSensitive, purpose: 'library',
    returnAccess: 'The same private TV media and instance remain available to Native after export.' }],
  ignorePrefixes: [{ identityRoot: path.parse(root).root, accessRoot: '/known-ignore-ancestors', style, caseSensitive,
    returnAccess: 'Declared empty ancestors of the isolated TV fixture.' }] };
  await writeFile(path.join(root, 'storage.json'), JSON.stringify(storage, null, 2) + '\n', { flag: 'wx' });
  return mountContract;
}
export async function installStoppedExport(root: string, instanceRoot: string, exported: string) {
  const destination = ownedPath(root, databaseFilename(instanceRoot)); ownedPath(root, exported);
  await stoppedDatabase(destination); await stoppedDatabase(exported);
  await rename(destination, ownedPath(root, path.join(root, 'native-before-node-export.db')));
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try { await unlink(ownedPath(root, destination + suffix)); } catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
  }
  await copyFile(exported, destination, constants.COPYFILE_EXCL);
  assert.deepEqual(await fileSnapshot(destination), await fileSnapshot(exported));
}
