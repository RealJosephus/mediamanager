import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { identityPathStyle } from '../../src/storage/uri.js';
import { IdentityAccessMap } from '../../src/storage/identity-mapping.js';
import { VirtualFileSystem } from '../../src/storage/vfs.js';
import { StorageError } from '../../src/storage/errors.js';
import { BookArchiveService } from '../../src/storage/archive-reader.js';
import { stageReadSnapshot } from '../../src/storage/read-snapshot.js';
import { LibraryChangedNotifier } from '../../src/sessions/library-changed-notifier.js';
import { QuickConnectService } from '../../src/users/quick-connect-service.js';
import { getHomeSections } from '../../src/users/emby-home-sections.js';
import { testDouble } from '../helpers/test-double.ts';
import type { StorageAdapter } from '../../src/storage/contracts.js';

test('§5.3: identityPathStyle distinguishes Windows drives from single-letter URI schemes', () => {
  assert.equal(identityPathStyle('C:\\Media\\movie.mkv'), 'windows');
  assert.equal(identityPathStyle('D:/Media/movie.mkv'), 'windows');
  assert.equal(identityPathStyle('C:'), 'windows');
  assert.equal(identityPathStyle('a://example.test/media/movie.mkv'), 'uri');
  assert.equal(identityPathStyle('x://host/path'), 'uri');
  assert.equal(identityPathStyle('/srv/media/movie.mkv'), 'posix');
});

test('§5.3: IdentityAccessMap enforces unique reverse URI mapping when scheme and origin prefixes coexist', () => {
  const map = new IdentityAccessMap();
  map.addPrefix({ identityRoot: 'https:', accessRoot: '/any-https', style: 'uri', caseSensitive: true, returnAccess: 'https' });
  map.addPrefix({ identityRoot: 'https://media.example', accessRoot: '/specific-https', style: 'uri', caseSensitive: true, returnAccess: 'https' });

  const url = 'https://media.example/video.mkv';
  const resolved = map.resolve({ identityPath: url, style: 'uri' });
  assert.ok(resolved.startsWith('/specific-https/'));
  assert.equal(map.identityFor(resolved).identityPath, url);

  const wrongVirtual = '/any-https/' + encodeURIComponent(url);
  assert.throws(() => map.identityFor(wrongVirtual), { code: 'not-found' });
});

test('§5.3: VirtualFileSystem.openResponse enforces RFC 9110 If-Range fallback to 200 on mismatch or weak ETag', async () => {
  const openCalls: Array<{ range?: unknown }> = [];
  const adapter = testDouble<StorageAdapter>({
    capabilities: { randomRead: true, read: true, list: true, stat: true },
    stat: async () => ({ name: 'file.bin', kind: 'file', size: 10n, version: '"v2"' }),
    openRead: async (_p, opts) => {
      openCalls.push({ range: opts?.range });
      const data = opts?.range ? Buffer.from('01234') : Buffer.from('0123456789');
      return {
        stream: Readable.from([data]),
        version: '"v2"',
        totalSize: 10n,
        contentLength: BigInt(data.length),
        range: opts?.range ? { start: 0n, end: 4n } : null,
        rangeHonored: Boolean(opts?.range),
        acceptRanges: 'bytes',
        close: async () => undefined,
      };
    },
  });
  const registry = { hasInstance: (id: string) => id === 'mem', getInstance: () => adapter };
  const vfs = new VirtualFileSystem(registry);
  vfs.mount({ path: '/media', instanceId: 'mem', root: '/', capabilities: {} });

  // Weak ETag must ignore Range and return 200 full body
  const weak = await vfs.openResponse('/media/file.bin', { rangeHeader: 'bytes=0-4', ifRange: 'W/"v2"' });
  assert.equal(weak.statusCode, 200);
  await weak.close();

  // Mismatched ETag must ignore Range and return 200 full body
  const mismatched = await vfs.openResponse('/media/file.bin', { rangeHeader: 'bytes=0-4', ifRange: '"v1"' });
  assert.equal(mismatched.statusCode, 200);
  await mismatched.close();

  // Matching strong ETag returns 206 partial body
  const matched = await vfs.openResponse('/media/file.bin', { rangeHeader: 'bytes=0-4', ifRange: '"v2"' });
  assert.equal(matched.statusCode, 206);
  await matched.close();

  assert.equal(openCalls[0].range, undefined);
  assert.equal(openCalls[1].range, undefined);
  assert.deepEqual(openCalls[2].range, { start: 0n, end: 4n });
});

test('§5.3: BookArchiveService caps concurrent workers via semaphore', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-archive-limit-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let active = 0;
  let peak = 0;
  const service = new BookArchiveService({
    spoolPath: dir,
    maxConcurrentWorkers: 1,
    identityMap: { resolve: () => '/books/a.cbz' },
    vfs: {
      openRead: async () => ({
        stream: Readable.from([Buffer.from('PK\x05\x06' + '\0'.repeat(18))]),
        version: '1',
        totalSize: 22n,
        contentLength: 22n,
        range: null,
        rangeHonored: false,
        acceptRanges: 'none',
        close: async () => undefined,
      }),
    },
    createWorker: () => {
      active += 1;
      peak = Math.max(peak, active);
      const emitter = new EventEmitter();
      setImmediate(() => emitter.emit('message', { id: 0, result: { entries: [], comment: new Uint8Array(0) } }));
      return {
        on: emitter.on.bind(emitter),
        postMessage: () => undefined,
        terminate: async () => { active -= 1; return 0; },
      } as never;
    },
  });
  t.after(() => service.close());

  const first = await service.openArchive({ Path: '/books/a.cbz' });
  let secondOpened = false;
  const secondPromise = service.openArchive({ Path: '/books/a.cbz' }).then(archive => { secondOpened = true; return archive; });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(secondOpened, false, 'second archive worker must queue behind maxConcurrentWorkers=1');
  await first.close();
  const second = await secondPromise;
  assert.equal(secondOpened, true);
  assert.equal(peak, 1);
  await second.close();
});

test('§5.3: stageReadSnapshot enforces maxBytes cap instead of full disk space', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-stage-cap-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await assert.rejects(
    stageReadSnapshot({
      openRead: async () => ({
        stream: Readable.from([Buffer.alloc(32)]),
        version: '1',
        totalSize: 32n,
        contentLength: 32n,
        range: null,
        rangeHonored: false,
        acceptRanges: 'none',
        close: async () => undefined,
      }),
    }, '/remote/file.mp3', { maxBytes: 16n }, dir),
    (error: unknown) => error instanceof StorageError && error.code === 'unavailable',
  );
});

test('§5.4: LibraryChangedNotifier continues notifying remaining users after one user lookup fails', async t => {
  const events = new EventEmitter();
  const sentTo: string[] = [];
  const errors: unknown[] = [];
  const notifier = new LibraryChangedNotifier({
    events: events as never,
    sessions: {
      getPrimaryUserIds: () => ['missing-user', 'valid-user'],
      sendMessageToUserSessions: async (ids) => { sentTo.push(...ids); },
    },
    users: {
      getUser: async (id) => (id === 'valid-user' ? { Id: id } : null),
    },
    library: {
      getLibraryUpdateInfo: async () => ({ ItemsAdded: ['1'], ItemsUpdated: [], ItemsRemoved: [], FoldersAddedTo: [], FoldersRemovedFrom: [], CollectionFolders: [] }),
    },
    delayMs: 1,
    onError: error => errors.push(error),
  });
  t.after(() => notifier.close());
  notifier.start();
  events.emit('ItemAdded', { Item: { Id: '11111111-1111-1111-1111-111111111111', Type: 'Movie', Path: '/media/movie.mkv', SourceType: 'Library' } });
  await new Promise(resolve => setTimeout(resolve, 30));
  await notifier.drain();
  assert.equal(errors.length, 1);
  assert.deepEqual(sentTo, ['valid-user']);
});

test('§5.4: QuickConnectService invalidates cached authorized secrets when TokenRevoked fires', async t => {
  const authEvents = new EventEmitter();
  const authentication = Object.assign(authEvents, {
    authenticateDirect: async () => ({ AccessToken: 'tok-123', User: { Id: 'u1' } }),
  });
  const service = new QuickConnectService({
    configuration: { QuickConnectAvailable: true },
    authentication,
  });
  t.after(() => service.close());

  const req = service.initiate({ Client: 'Web', Device: 'Browser', DeviceId: 'd1', Version: '1.0' });
  await service.authorize('11111111-1111-1111-1111-111111111111', req.Code);
  assert.equal(service.authenticate(req.Secret).AccessToken, 'tok-123');
  authEvents.emit('TokenRevoked', 'tok-123');
  assert.throws(() => service.authenticate(req.Secret), { status: 404 });
});

test('§5.4: getHomeSections treats null ExcludedFolders as empty instead of throwing', async () => {
  const user = { Id: '11111111-1111-1111-1111-111111111111', Configuration: { LatestItemsExcludes: [] } };
  const layout = [{ Id: 's1', SectionType: 'latestmediablock', ExcludedFolders: null }];
  const sections = await getHomeSections({
    store: {
      run: async (op: (db: { rows: () => Promise<Array<{ Value: string }>> }) => Promise<unknown>) => op({
        rows: async () => [{ Value: JSON.stringify(layout) }],
      }),
    } as never,
    users: { loadUser: async () => user } as never,
    library: { getViews: async () => ({ Items: [{ Id: '22222222-2222-2222-2222-222222222222', Name: 'Movies', CollectionType: 'movies' }] }) },
  }, user.Id);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].SectionType, 'latestmedia');
});
