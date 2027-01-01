import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { inspectInstanceConfiguration } from '../../src/configuration.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { startProductionInstance } from '../../src/main.js';
import { cloneDirectory, exists, fileHash, inventory } from '../../src/migration/emby/files.js';
import { cloneStoppedInstance } from '../../src/migration/instance-copy.js';
import { discoverInstanceState } from '../../src/migration/instance-state.js';
import { rebaseSystemConfiguration } from '../../src/migration/instance-system-configuration.js';
import { nativeGuid } from '../../src/users/native.js';
import { resolveNativeTools } from '../../tools/compat/native-process-inputs.ts';
import { migrateInstance } from '../../tools/database/migrate-instance.ts';
import { planStorage } from '../../tools/database/plan-storage.ts';
import { nativeInstanceInputs } from '../../tools/validation/native-instance-inputs.ts';
import { validationExecutable } from '../../tools/validation/paths.ts';
import { dropPostgresTestDatabase, postgresTestConnectionString } from '../database/postgres-fixture.ts';
import { startOwnedMediaProxy } from '../helpers/library-exchange-media-proxy.ts';
import { orderedExchangeSnapshot } from '../helpers/ordered-exchange-snapshot.ts';
import { handoffSpace } from './helpers/handoff-space.ts';
import { startNative, type ReferenceLaunch } from './helpers/running-jellyfin.ts';

type Volumes = { movies: string; artwork: string };
export type HandoffDeployment = {
  separateArtwork?: boolean;
  reference?: (volumes: Volumes) => ReferenceLaunch;
  afterReferenceStop?: () => Promise<void>;
  manager?: (volumes: Volumes, environment: NodeJS.ProcessEnv, port: number) => Promise<{ close(): Promise<void> }>;
  delivery?: (source: Volumes & { instance: string; schema: string; serverId: string; work: string }) => Promise<string>;
};

export async function nativeHandoff(t: TestContext, deployment: HandoffDeployment = {}) {
  const { initialization } = await nativeInstanceInputs();
  const { ffmpeg } = await resolveNativeTools();
  const mediaTools = { ...process.env, MEDIAMANAGER_FFMPEG: ffmpeg };
  const work = await realpath(await mkdtemp(path.join(tmpdir(), 'mm-native-return-')));
  t.after(() => rm(work, { recursive: true, force: true }));
  const original = path.join(work, 'original');
  await cloneStoppedInstance({ instanceState: await discoverInstanceState({ instanceRoot: initialization.root }), destination: original });
  const db = (instance: string) => path.join(instance, 'data/data/jellyfin.db');
  const setup = new DatabaseSync(db(original), { readOnly: true });
  let token: string, userId: string;
  try {
    const account = setup.prepare('SELECT AccessToken, UserId FROM Devices WHERE AccessToken IS NOT NULL AND UserId IS NOT NULL LIMIT 1').get();
    assert.ok(account && typeof account.AccessToken === 'string' && account.AccessToken.length > 0);
    token = account.AccessToken;
    userId = nativeGuid(account.UserId);
  } finally { setup.close(); }
  if (deployment.separateArtwork) {
    // Configure the disposable, unpopulated clone before the first native
    // launch. The reference owns all artwork written from this point on.
    const external = await realpath(await mkdtemp('/dev/shm/mm-native-artwork-'));
    t.after(() => rm(external, { recursive: true, force: true }));
    assert.notEqual((await stat(external)).dev, (await stat(work)).dev);
    const metadata = path.join(external, 'metadata');
    const seed = path.join(original, 'data/metadata');
    if (await exists(seed)) {
      await cloneDirectory(seed, metadata);
      await rm(seed, { recursive: true });
    } else await mkdir(metadata);
    const config = path.join(original, 'config/system.xml');
    await writeFile(config, rebaseSystemConfiguration(await readFile(config), { MetadataPath: metadata },
      { allowNewMetadataPath: true }));
    assert.equal((await inspectInstanceConfiguration(original)).metadataPath, metadata);
  }
  const { networkConfiguration, metadataPath: artwork, serverId } = await inspectInstanceConfiguration(original);
  const port = Number(networkConfiguration!.InternalHttpPort);
  const movies = path.join(work, 'Movies'), folder = path.join(movies, 'Winter (2026)');
  await mkdir(folder, { recursive: true });
  const movie = path.join(folder, 'Winter (2026).mkv');
  const generate = (...args: string[]) => execFileSync(validationExecutable('ffmpeg', mediaTools),
    ['-loglevel', 'error', '-f', 'lavfi', ...args]);
  generate('-i', 'testsrc2=size=160x90:rate=3', '-t', '360', '-c:v', 'mpeg4', '-threads', '1', movie);
  const poster = (color: string) => generate('-i', 'color=' + color + ':size=120x180', '-frames:v', '1',
    '-threads', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1');
  const nfo = path.join(folder, 'movie.nfo');
  await writeFile(nfo, '\ufeff<movie><title>Winter</title><plot>Crête &amp; Soleil</plot><lockdata>true</lockdata><custom>untouched</custom></movie>\r\n');
  const subtitle = path.join(folder, 'Winter (2026).en.srt');
  await writeFile(subtitle, '1\r\n00:02:00,000 --> 00:02:12,000\r\nAbove the lake.\r\n');
  const files = await inventory(movies);
  // The designated Jellyfin build probes local files through LocalMediaProxy,
  // including external tracks. Serve only the two original fixture files.
  const media = async (filename: string, contentType: string) => ({ filename, contentType,
    expected: { bytes: (await stat(filename)).size, sha256: await fileHash(filename) } });
  const proxy = await startOwnedMediaProxy([await media(movie, 'video/x-matroska'), await media(subtitle, 'application/x-subrip')]);
  t.after(() => proxy.close());
  const headers = { Authorization: 'MediaBrowser Token="' + token + '"' };
  const base = 'http://127.0.0.1:' + port;
  const call = async (route: string, data?: object) => {
    const upload = Buffer.isBuffer(data);
    const response = await fetch(base + '/' + route, { headers: { ...headers,
      ...data && { 'Content-Type': upload ? 'image/png' : 'application/json' } }, signal: AbortSignal.timeout(15000),
      method: data ? 'POST' : 'GET', body: upload ? data.toString('base64') : JSON.stringify(data) });
    assert.ok(response.ok, route + ' returned ' + response.status);
    return response;
  };
  const find = async () => {
    const items = (await (await call('Items?Recursive=true&IncludeItemTypes=Movie&Fields=Path,MediaStreams,Overview&EnableUserData=true')).json()).Items;
    return items.find((item: { Path: string }) => item.Path === movie);
  };
  const write = async (id: string, seconds: number, favorite: boolean, color: string) => {
    await (await call('Items/' + id + '/Images/Primary', poster(color))).arrayBuffer();
    await (await call('UserItems/' + id + '/UserData', { IsFavorite: favorite, Played: false,
      PlaybackPositionTicks: seconds * 10000000 })).arrayBuffer();
  };
  const check = async (id: string, seconds: number, favorite: boolean, red: boolean) => {
    assert.equal((await (await call('System/Info/Public')).json()).Id, serverId);
    const film = await find();
    assert.equal(film.Id, id);
    assert.equal(film.Overview, 'Crête & Soleil');
    assert.ok(film.MediaStreams.some((s: { IsExternal?: boolean; Type: string }) => s.IsExternal && s.Type === 'Subtitle'));
    assert.equal(film.UserData.PlaybackPositionTicks, seconds * 10000000);
    assert.equal(film.UserData.IsFavorite, favorite);
    const image = await (await call('Items/' + id + '/Images/Primary')).arrayBuffer();
    const rgb = execFileSync(validationExecutable('ffmpeg', mediaTools), ['-loglevel', 'error', '-i', 'pipe:0', '-vf', 'scale=1:1',
      '-frames:v', '1', '-threads', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { input: Buffer.from(image) });
    assert.ok(red ? rgb[0] > 200 && rgb[2] < 40 : rgb[2] > 200 && rgb[0] < 40);
    const stream = await fetch(base + '/Videos/' + id + '/stream?Static=true&MediaSourceId=' + id, {
      headers: { ...headers, Range: 'bytes=1024-2047' }, signal: AbortSignal.timeout(15000) });
    assert.equal(stream.status, 206);
    assert.deepEqual(Buffer.from(await stream.arrayBuffer()), (await readFile(movie)).subarray(1024, 2048));
  };
  const volumes = { movies, artwork };
  const launch = deployment.reference?.(volumes);
  const native = await startNative(original, port, token, { evidenceDirectory: work, launch });
  let id: string;
  try {
    await call('Library/VirtualFolders?name=Movies&collectionType=movies&refreshLibrary=false', {
      LibraryOptions: { PathInfos: [{ Path: movies }], EnableRealtimeMonitor: false, EnableInternetProviders: false,
        SaveLocalMetadata: false, TypeOptions: [{ Type: 'Movie', MetadataFetchers: [], ImageFetchers: [] }] },
    });
    await call('Library/Refresh', {});
    let item;
    for (let i = 0; i < 100; i++) {
      item = await find();
      if (item?.MediaStreams?.some((stream: { Type: string; IsExternal: boolean }) =>
        stream.Type === 'Subtitle' && stream.IsExternal) && item.Overview) break;
      await delay(400);
    }
    assert.ok(item?.Id);
    for (const file of [movie, subtitle]) assert.ok(proxy.report.requests.some(request =>
      request.filename === file && request.method === 'GET' && request.bodyBytes && [200, 206].includes(request.status!)),
    'Jellyfin must probe ' + path.basename(file) + ' before handoff');
    id = item.Id;
    await write(id, 120, false, 'red');
    await check(id, 120, false, true);
  } finally { await native.stop(); }
  await native.assertStopped();
  await deployment.afterReferenceStop?.();
  assert.ok(Object.keys((await inventory(artwork)).members).some(file => /\.(png|jpe?g|webp)$/iu.test(file)));
  const originalDigest = await fileHash(db(original));
  const schemas = new Set<string>();
  const measured = handoffSpace(t, work, artwork, postgresTestConnectionString!, schemas);
  const env = { ...process.env, MEDIAMANAGER_POSTGRES: postgresTestConnectionString! };
  const pg = (schema: string) => ['--schema', schema, '--postgres-url-env', 'MEDIAMANAGER_POSTGRES'];
  const handoff = ['--stopped', 'confirmed', '--metadata', 'reuse'];
  t.after(async () => {
    for (const schema of schemas) await dropPostgresTestDatabase(await PostgresDatabase.open({ connectionString: postgresTestConnectionString!, schema }));
  });
  const stages = {
    import: { directory: 'Manager', seconds: 120, favorite: false, red: true },
    reinstall: { directory: 'Reinstalled', seconds: 180, favorite: false, red: true },
    'ssh-reinstall': { directory: 'Received', seconds: 210, favorite: true, red: false },
  };
  async function visit(source: string, phase: keyof typeof stages) {
    const expected = stages[phase];
    const active = phase === 'ssh-reinstall' ? path.join(source, 'data/metadata') : artwork;
    const schema = 'handoff_' + randomUUID().replaceAll('-', '');
    const instance = await measured(phase, async () => {
      const result = await migrateInstance(['--jellyfin', source, '--mode', 'compact', ...handoff,
        '--expect-server-id', serverId, '--output', path.join(work, expected.directory), ...pg(schema)], env);
      if (result.reviewOnly) throw new Error('No PostgreSQL installation');
      schemas.add(schema);
      assert.equal(result.verified, true);
      assert.equal(result.keepMetadataDirectory, active);
      return result.instancePath;
    });
    assert.equal((await inspectInstanceConfiguration(instance)).metadataPath, active);
    assert.equal(await exists(db(instance)), false);
    assert.equal(await exists(path.join(instance, 'data/metadata')), false);
    const storage = await planStorage(['--instance', instance, ...pg(schema), '--output', instance + '.storage.json'], env);
    assert.ok(storage.output);
    const environment = { ...env, MEDIAMANAGER_POSTGRES_SCHEMA: schema, MEDIAMANAGER_STORAGE: storage.output,
      MEDIAMANAGER_INSTANCE: instance };
    const manager = deployment.manager ? await deployment.manager({ movies, artwork: active }, environment, port)
      : await startProductionInstance({ environment });
    try {
      await check(id, expected.seconds, expected.favorite, expected.red);
      if (phase === 'import') {
        await write(id, 150, true, 'blue');
        await check(id, 150, true, false);
      }
    } finally { await manager.close(); }
    return { instance, schema, storage: storage.output };
  }
  const missingSubtitle = async (direction: string[], environment: NodeJS.ProcessEnv) => {
    const output = path.join(work, 'Rejected');
    await rename(subtitle, subtitle + '.offline');
    try {
      await assert.rejects(migrateInstance([...direction, ...handoff, '--output', output], environment),
        /Jellyfin external stream file: .*Winter .*\.en\.srt/u);
      assert.equal(await exists(output), false);
    } finally { await rename(subtitle + '.offline', subtitle); }
  };
  await measured('rejected-import', () => missingSubtitle(['--jellyfin', original, '--mode', 'compact',
    ...pg('unpublished_' + randomUUID().replaceAll('-', '').slice(0, 20))], env));
  const first = await visit(original, 'import');
  const installed = { ...env, MEDIAMANAGER_INSTANCE: first.instance, MEDIAMANAGER_STORAGE: first.storage };
  await measured('rejected-return', () => missingSubtitle(['--return', first.instance, ...pg(first.schema)], installed));
  const returned = await measured('return', () => migrateInstance(['--return', first.instance, ...handoff, ...pg(first.schema),
    '--output', path.join(work, 'Returned')], installed));
  if (returned.reviewOnly) throw new Error('No native return');
  assert.equal((await inspectInstanceConfiguration(returned.instancePath)).metadataPath, artwork);
  assert.equal(await exists(path.join(returned.instancePath, 'data/metadata')), false);
  const restarted = await startNative(returned.instancePath, port, token, { evidenceDirectory: work, evidenceName: 'native-return', launch });
  try {
    await check(id, 150, true, false);
    await write(id, 180, false, 'red');
    await check(id, 180, false, true);
  } finally { await restarted.stop(); }
  await restarted.assertStopped();
  await deployment.afterReferenceStop?.();
  const digest = await fileHash(db(returned.instancePath));
  const latest = await visit(returned.instancePath, 'reinstall');
  const delivery = deployment.delivery;
  if (delivery) {
    // Reopen the offline schemas independently of the HTTP services. The
    // sender and receiver share IDs, but must retain distinct watch states.
    const coldCatalog = async (schema: string, seconds: number, favorite: boolean) => {
      const database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString!, schema,
        deferRuntimeSchemaInitialization: true });
      try {
        const rows = await database.rows('UserData', { where: { ItemId: nativeGuid(id), UserId: userId },
          columns: ['PlaybackPositionTicks', 'IsFavorite', 'Played'] });
        assert.ok(rows.some(row => row.PlaybackPositionTicks === BigInt(seconds) * 10000000n &&
          row.IsFavorite === favorite && row.Played === false));
        return await orderedExchangeSnapshot(database, { signal: t.signal });
      } finally { await database.close(); }
    };
    const before = await coldCatalog(latest.schema, 180, false);
    const local = await inventory(artwork, { attributes: true });
    const target = await measured('ssh', () => delivery({ ...volumes, ...latest, serverId, work }));
    const metadata = path.join(target, 'data/metadata');
    assert.equal((await inspectInstanceConfiguration(target)).metadataPath, metadata);
    assert.deepEqual((await inventory(metadata)).members, local.members);
    const launchRemote = deployment.reference?.({ movies, artwork: metadata });
    for (const cold of [false, true]) {
      const remote = await startNative(target, port, token, { evidenceDirectory: work,
        evidenceName: cold ? 'remote-restart' : 'remote-receipt', launch: launchRemote });
      try {
        if (!cold) {
          await check(id, 180, false, true);
          await write(id, 210, true, 'blue');
        }
        await check(id, 210, true, false);
      } finally { await remote.stop(); }
      await remote.assertStopped();
      await deployment.afterReferenceStop?.();
    }
    const received = await fileHash(db(target));
    const reimported = await visit(target, 'ssh-reinstall');
    assert.notEqual(reimported.schema, latest.schema);
    assert.notEqual(reimported.schema, first.schema);
    await coldCatalog(reimported.schema, 210, true);
    assert.equal(await fileHash(db(target)), received);
    assert.deepEqual(await coldCatalog(latest.schema, 180, false), before);
    assert.deepEqual(await inventory(artwork, { attributes: true }), local);
    t.diagnostic('Reimported the SSH recipient after native writes. The sender retained its catalog, order and artwork.');
  }
  assert.equal(await fileHash(db(returned.instancePath)), digest);
  assert.equal(await fileHash(db(original)), originalDigest);
  assert.deepEqual(await inventory(movies), files);
  await proxy.close();
  assert.deepEqual(proxy.report.errors, []);
}
