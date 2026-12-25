import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { HttpResult } from '../../src/http/binding.js';
import { ChannelService } from '../../src/library/channel-service.js';
import { ImageProcessor, checkSvg, validateImageUpload } from '../../src/images/processor.js';
import { buildRemoteProbeArguments, probeRemoteRaw } from '../../src/storage/ffprobe.js';
import { VirtualFileSystem } from '../../src/storage/vfs.js';
import type { StorageAdapter } from '../../src/storage/contracts.js';
import { registerPluginRoutes } from '../../src/http/plugin-routes.js';
import { AuthenticationService, type AuthenticatedUser, type RequestAuthentication } from '../../src/users/authentication-service.js';
import { LiveStreamsService } from '../../src/playback/live-streams.js';
import { md5Guid } from '../../src/core/identity.js';
import { testDouble } from '../helpers/test-double.ts';

type AuthOptions = Required<NonNullable<ConstructorParameters<typeof AuthenticationService>[0]>>;
type LiveStreamOpts = ConstructorParameters<typeof LiveStreamsService>[0];
type PluginRouteServices = Parameters<typeof registerPluginRoutes>[1];
type ChannelOpts = ConstructorParameters<typeof ChannelService>[0];

test('S-3: checkSvg enforces element, depth, and attribute complexity caps', () => {
  const deep = '<svg xmlns="http://www.w3.org/2000/svg">' + '<g>'.repeat(70) + '</g>'.repeat(70) + '</svg>';
  assert.throws(() => checkSvg(Buffer.from(deep, 'utf8'), 'deep.svg'), { code: 'unsafe-image' });

  const manyElements = '<svg xmlns="http://www.w3.org/2000/svg">' + '<rect/>'.repeat(10_005) + '</svg>';
  assert.throws(() => checkSvg(Buffer.from(manyElements, 'utf8'), 'many.svg'), { code: 'unsafe-image' });

  const manyAttrs = '<svg xmlns="http://www.w3.org/2000/svg"><rect ' + Array.from({ length: 135 }, (_, i) => `a${i}="1"`).join(' ') + '/></svg>';
  assert.throws(() => checkSvg(Buffer.from(manyAttrs, 'utf8'), 'attrs.svg'), { code: 'unsafe-image' });
});

test('S-3: ImageProcessor validates SVG on HEAD passthrough and does not fall back to raw original on invalid-image', async () => {
  const processor = new ImageProcessor({ logger: { error() {} } });
  const badSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
  await assert.rejects(processor.process({
    image: { Path: '/media/icon.svg' },
    assets: {
      stat: async () => ({ Path: '/media/icon.svg', kind: 'file', size: badSvg.length, modified: new Date().toISOString(), version: 'v1', versionReliability: 'strong' as const }),
      read: async () => badSvg,
    },
    skipPassthroughRead: true,
    SupportedOutputFormats: ['Svg'],
  }), { code: 'unsafe-image' });

  const notImage = Buffer.from('not a real png payload', 'utf8');
  await assert.rejects(validateImageUpload(notImage, '.png'), { code: 'invalid-image' });
  await processor.close();
});

test('S-4: HTTPS probe whitelist omits plain http downgrade and probeRemoteRaw blocks cloud metadata origin', async () => {
  const args = buildRemoteProbeArguments('https://media.example.com/stream.m3u8');
  const idx = args.indexOf('-protocol_whitelist');
  assert.ok(idx >= 0);
  const protocols = args[idx + 1].split(',');
  assert.ok(protocols.includes('https'));
  assert.ok(!protocols.includes('http'), 'HTTPS probe whitelist must not permit plain HTTP downgrade.');

  await assert.rejects(probeRemoteRaw('http://169.254.169.254/latest/meta-data/', {
    executable: process.execPath,
  }), /private, loopback, or link-local/i);
});

test('S-5: RequiresElevation rejects disabled admins and combined Default+RequiresElevation rejects remote-blocked admins', () => {
  const authService = new AuthenticationService({
    isLocalNetwork: () => false,
    serverId: 'test-server',
    users: testDouble<AuthOptions['users']>({}),
    store: testDouble<AuthOptions['store']>({}),
  });
  const disabledAdmin = testDouble<AuthenticatedUser>({
    Id: '11111111-1111-1111-1111-111111111111',
    Username: 'Admin',
    Policy: { IsAdministrator: true, IsDisabled: true, EnableRemoteAccess: true },
  });
  assert.throws(() => authService.authorize(testDouble<RequestAuthentication>({
    IsAuthenticated: true, IsAdministrator: true, IsApiKey: false, User: disabledAdmin,
  }), { policy: 'RequiresElevation', remoteEndPoint: '203.0.113.10' }), { status: 403 });

  const remoteBlockedAdmin = testDouble<AuthenticatedUser>({
    Id: '11111111-1111-1111-1111-111111111111',
    Username: 'Admin',
    Policy: { IsAdministrator: true, IsDisabled: false, EnableRemoteAccess: false },
  });
  assert.equal(authService.authorize(testDouble<RequestAuthentication>({
    IsAuthenticated: true, IsAdministrator: true, IsApiKey: false, User: remoteBlockedAdmin,
  }), { policy: 'RequiresElevation', remoteEndPoint: '203.0.113.10' }), true);
  assert.throws(() => authService.authorize(testDouble<RequestAuthentication>({
    IsAuthenticated: true, IsAdministrator: true, IsApiKey: false, User: remoteBlockedAdmin,
  }), { policy: ['Default', 'RequiresElevation'], remoteEndPoint: '203.0.113.10' }), { status: 403 });
});

test('S-5: LiveStreamsService enforces owner check when non-admin closes another user live stream', async () => {
  const service = new LiveStreamsService({
    tuners: testDouble<LiveStreamOpts['tuners']>({
      name: 'Default',
      getChannelStreamMediaSources: async () => [{
        mode: 'native',
        mediaSource: { Id: 'src1', Path: 'http://tuner.test/ch1', Protocol: 'Http', MediaStreams: [] },
      }],
      getChannelStream: async () => ({
        mode: 'native',
        sharing: null as unknown as object,
        tunerHostId: 'tuner1',
        mediaSource: { Id: 'src1', Path: 'http://tuner.test/ch1', Protocol: 'Http', MediaStreams: [] },
        close: async () => {},
        forkRead: async () => { throw new Error('unused'); },
      }),
    }),
    library: testDouble<LiveStreamOpts['library']>({
      itemCreation: {
        getItemById: async () => ({
          Id: '22222222-2222-2222-2222-222222222222',
          Type: 'LiveTvChannel',
          ServiceName: 'Default',
          ExternalId: 'ch1',
          ChannelType: 'TV',
        }),
      },
    }),
    probe: { addMediaInfo: async source => source },
    getLocalApiUrl: () => 'http://127.0.0.1:8096',
  });
  try {
    const providerId = md5Guid('Jellyfin.LiveTv.LiveTvMediaSourceProvider');
    const opened = await service.open(
      { OpenToken: `${providerId}_ch_22222222222222222222222222222222_src1` },
      { ownerUserId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' },
    );
    await assert.rejects(
      service.closeLiveStream(opened.MediaSource.LiveStreamId, { userId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', isAdmin: false }),
      { status: 403 },
    );
    await service.closeLiveStream(opened.MediaSource.LiveStreamId, { userId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', isAdmin: false });
  } finally {
    await service.close();
  }
});

test('S-7: elevated storage edits round-trip only credential presence flags when entries change order', async () => {
  let stored: Record<string, unknown> = {
    instances: [
      { id: 'a', type: 'remote', credentials: { password: 'private-a' }, config: {} },
      { id: 'b', type: 'remote', credentials: { token: 'private-b' }, config: {} },
    ],
    mounts: [],
    prefixes: [],
  };
  const routes = new Map<string, (ctx: unknown) => unknown>();
  registerPluginRoutes(
    ((method: string, route: string | readonly string[], handler: (ctx: unknown) => unknown) => {
      for (const path of Array.isArray(route) ? route : [route]) routes.set(`${method} ${path}`, handler);
    }) as never,
    {
      plugins: testDouble<NonNullable<PluginRouteServices['plugins']>>({}),
      storage: {
        configuration: () => structuredClone(stored),
        configure: value => { stored = structuredClone(value as Record<string, unknown>); return structuredClone(stored); },
        types: () => [],
        status: () => [],
        management: () => assert.fail('Unexpected connection list'),
        manage: () => assert.fail('Unexpected connection edit'),
        deliveryStatus: () => ({ revision: 'initial', mounts: [] }),
        checkMount: () => assert.fail('Unexpected mount check'),
        checkProxy: () => assert.fail('Unexpected proxy check'),
        updateDelivery: () => assert.fail('Unexpected delivery update'),
        bindPath: () => structuredClone(stored),
      },
    },
  );
  const getHandler = routes.get('GET /Storage/Configuration')!;
  const postHandler = routes.get('POST /Storage/Configuration')!;
  const result = await getHandler({});
  assert.ok(result instanceof HttpResult);
  assert.equal(result.headers?.['Cache-Control'], 'private, no-store');
  const response = result.body as { instances: Array<{ id: string; credentials: Record<string, boolean> }> };
  assert.deepEqual(response.instances.map(row => row.credentials), [{ password: true }, { token: true }]);
  assert.ok(!JSON.stringify(response).includes('private-'));
  response.instances.reverse();
  const updated = await postHandler({ body: response });
  assert.deepEqual(stored, response);
  assert.ok(updated instanceof HttpResult);
  assert.deepEqual(updated.body, response);
  const bound = await routes.get('POST /Storage/Bindings')!({ body: {} });
  assert.deepEqual(bound, updated);
});

test('S-7: VirtualFileSystem prevents mutating read-only child mount via case-aliased path on case-insensitive hosts', async () => {
  const instances = new Map<string, StorageAdapter>();
  const makeAdapter = (writable: boolean): StorageAdapter => testDouble<StorageAdapter>({
    capabilities: {
      randomRead: true, reliableLength: true, reliableVersion: false, directorySnapshot: false,
      create: writable, replace: writable, mkdir: writable, delete: writable, rename: writable,
      atomicReplace: writable, conditionalWrite: false, directLease: false, watch: false, writeModified: writable,
    },
    write: async () => ({ size: 1n }),
  });
  instances.set('rw', makeAdapter(true));
  instances.set('ro', makeAdapter(false));
  const vfs = new VirtualFileSystem({
    hasInstance: id => instances.has(id),
    getInstance: id => instances.get(id)!,
  });
  vfs.mount({ path: '/media', instanceId: 'rw', root: '/', capabilities: {} });
  vfs.mount({ path: '/media/readonly', instanceId: 'ro', root: '/', capabilities: {} });
  await assert.rejects(vfs.write('/media/readonly/file.txt', Buffer.from('x')), { code: 'not-supported' });
  if (process.platform === 'win32' || process.platform === 'darwin') {
    await assert.rejects(vfs.write('/media/READONLY/file.txt', Buffer.from('x')), { code: 'permission-denied' });
    assert.throws(() => vfs.mount({ path: '/media/READONLY', instanceId: 'rw', root: '/', capabilities: {} }), { code: 'already-exists' });
  }
});

test('S-2: ChannelService latest items skips channels blocked or disabled for the requesting user without invoking provider', async () => {
  let fetched = 0;
  const service = new ChannelService({
    users: testDouble<ChannelOpts['users']>({ getUser: async () => null }),
    library: testDouble<ChannelOpts['library']>({
      options: { programDataPath: 'C:\\state', configuration: {} },
      withChannelItemOperation: async (_access: unknown, operation: () => unknown) => operation(),
      orderChannelProviders: async providers => providers,
      ensureChannel: async () => { fetched++; throw new Error('blocked channel must not be ensured'); },
    }),
    plugins: testDouble<ChannelOpts['plugins']>({
      entries: () => [{
        name: 'BlockedChannel',
        type: 'CustomChannel',
        isEnabledFor: () => false,
        getLatestMedia: async () => { fetched++; return { Items: [] }; },
      }],
    }),
  });
  const access = service.admitOperation();
  try {
    const result = await access.getLatestChannelItems({
      User: { Id: '33333333-3333-3333-3333-333333333333', Policy: { EnableAllChannels: true, BlockedChannels: [] } } as never,
    });
    assert.deepEqual(result.Items, []);
    assert.equal(fetched, 0);
  } finally {
    await access.release();
    await service.close();
  }
});

test('SEC-1/CI-06: probeRemoteRaw and probeLiveRaw enforce outbound policy across DNS, redirects, and transport stubs', async () => {
  const { probeLiveRaw } = await import('../../src/storage/ffprobe.js');
  const { LiveStreamReadBridge } = await import('../../src/playback/live-stream-bridge.js');
  const transportTargets: string[] = [];
  const stubFetch = async (url: string) => {
    transportTargets.push(url);
    if (url === 'http://public.example/redirect-private') {
      return new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1:8096/secret' } });
    }
    if (url === 'http://public.example/redirect-dns-private') {
      return new Response(null, { status: 302, headers: { Location: 'http://internal.example/secret' } });
    }
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
  };
  const stubLookup = async (host: string) => {
    if (host === 'public.example') return [{ address: '93.184.216.34', family: 4 }];
    if (host === 'internal.example') return [{ address: '10.0.0.5', family: 4 }];
    if (host === 'metadata.example') return [{ address: '169.254.169.254', family: 4 }];
    return [{ address: '127.0.0.1', family: 4 }];
  };

  for (const target of ['http://127.0.0.1:8096/admin', 'http://192.168.1.50:5004/ch1', 'http://169.254.169.254/latest/meta-data/']) {
    await assert.rejects(
      probeRemoteRaw(target, { executable: 'mediamanager-nonexistent-ffprobe-test', lookup: stubLookup, fetch: stubFetch }),
      /private, loopback, or link-local addresses are not allowed/u,
    );
    await assert.rejects(
      probeLiveRaw(target, { executable: 'mediamanager-nonexistent-ffprobe-test', lookup: stubLookup, fetch: stubFetch }),
      /private, loopback, or link-local addresses are not allowed/u,
    );
  }
  for (const host of ['internal.example', 'metadata.example']) {
    await assert.rejects(
      probeRemoteRaw(`http://${host}/stream.ts`, { executable: 'mediamanager-nonexistent-ffprobe-test', lookup: stubLookup, fetch: stubFetch }),
      /disallowed or empty address/u,
    );
  }
  await assert.rejects(
    probeRemoteRaw('http://169.254.169.254/latest/meta-data/', {
      executable: 'mediamanager-nonexistent-ffprobe-test',
      allowedPrivateOrigins: ['http://169.254.169.254'],
      lookup: stubLookup,
      fetch: stubFetch,
    }),
    /private, loopback, or link-local addresses are not allowed/u,
  );
  assert.equal(transportTargets.length, 0);

  const bridge = new LiveStreamReadBridge();
  try {
    const tunerOrigin = 'http://192.168.1.50:5004';
    const tunerLease = await bridge.leaseRemoteHttp(`${tunerOrigin}/ch1`, {
      allowedPrivateOrigins: [tunerOrigin],
      lookup: stubLookup,
      fetch: stubFetch,
    });
    try {
      const res = await fetch(tunerLease.url);
      assert.equal(res.status, 200);
      assert.equal(await res.text(), 'ok');
    } finally {
      await tunerLease.release();
    }
    assert.deepEqual(transportTargets, [`${tunerOrigin}/ch1`]);

    for (const redirectPath of ['/redirect-private', '/redirect-dns-private']) {
      const publicLease = await bridge.leaseRemoteHttp(`http://public.example${redirectPath}`, {
        allowedPrivateOrigins: [],
        lookup: stubLookup,
        fetch: stubFetch,
      });
      try {
        const res = await fetch(publicLease.url);
        assert.ok(res.status >= 400, `Redirect ${redirectPath} must be rejected`);
      } finally {
        await publicLease.release();
      }
    }
    assert.equal(transportTargets.some(target => target.includes('127.0.0.1') || target.includes('internal.example')), false);
  } finally {
    await bridge.close();
  }
});

test('SEC-2: LiveTvRecordingsService.deleteRecording refuses structural folders and non-recording library items', async () => {
  const { LiveTvRecordingsService } = await import('../../src/library/live-tv-recordings-service.js');
  const dataPath = path.resolve('isolated-sec2-recordings');
  const recordingDir = path.join(dataPath, 'recordings');
  const recordingFolderId = '11111111-1111-1111-1111-111111111101';
  const moviesFolderId = '22222222-2222-2222-2222-222222222202';
  const deleted: string[] = [];
  const items = new Map<string, Record<string, unknown>>([
    ['user-root', { Id: '33333333-3333-3333-3333-333333333301', Type: 'UserRootFolder', IsFolder: true, Path: dataPath, TopParentId: null, ParentId: null }],
    ['collection', { Id: moviesFolderId, Type: 'CollectionFolder', IsFolder: true, Path: path.join(dataPath, 'movies'), TopParentId: moviesFolderId, ParentId: null }],
    ['movie', { Id: '44444444-4444-4444-4444-444444444401', Type: 'Movie', IsFolder: false, Path: path.join(dataPath, 'movies', 'Film.mkv'), TopParentId: moviesFolderId, ParentId: moviesFolderId }],
    ['recording-folder', { Id: recordingFolderId, Type: 'Folder', IsFolder: true, Path: recordingDir, TopParentId: recordingFolderId, ParentId: null }],
    ['recording', { Id: '55555555-5555-5555-5555-555555555501', Type: 'Video', IsFolder: false, Path: path.join(recordingDir, 'News.ts'), TopParentId: recordingFolderId, ParentId: recordingFolderId }],
  ]);
  const service = new LiveTvRecordingsService({
    dataPath,
    liveTv: {
      admitRead: () => ({
        getConfiguration: async () => ({ RecordingPath: recordingDir, MovieRecordingPath: null, SeriesRecordingPath: null }),
        release() {},
      }),
    } as never,
    mediaAssets: { stat: async identity => ({ kind: identity === recordingDir ? 'directory' : 'file' }) },
    library: {
      resolveLiveTvRecordingFolders: async () => ({ folderIds: [recordingFolderId], Items: [] }),
      queryLiveTvRecordings: async () => ({ Items: [], TotalRecordCount: 0, StartIndex: 0 }),
      getItem: async () => null,
      getDeletionItem: async id => items.has(id) ? { item: items.get(id) as never } : null,
      deleteItem: async item => { deleted.push(item.Id); },
    },
  });

  for (const blocked of ['user-root', 'collection', 'movie', 'recording-folder']) {
    assert.equal(await service.deleteRecording(blocked), false, `${blocked} must not be deletable via LiveTv/Recordings`);
  }
  assert.deepEqual(deleted, []);
  assert.equal(await service.deleteRecording('recording'), true);
  assert.deepEqual(deleted, ['55555555-5555-5555-5555-555555555501']);
});

test('SEC-5: shared-device revocation scopes endByDevice to the revoked user and TranscodeJobs.stop blocks cross-user termination', async () => {
  const { TranscodeJobs } = await import('../../src/playback/transcode-jobs.js');
  const endedCalls: Array<[string, string | null | undefined]> = [];
  const deviceRow = { Id: 1, UserId: '11111111-1111-1111-1111-111111111111', DeviceId: 'shared-tv', AccessToken: 'tok-user-a' };
  const authService = new AuthenticationService({
    isLocalNetwork: () => true,
    serverId: 'test-server',
    users: testDouble<AuthOptions['users']>({}),
    store: testDouble<AuthOptions['store']>({
      transaction: async (op: (db: unknown) => Promise<unknown>) => op({
        rows: async () => [deviceRow],
        delete: async () => 1n,
      }),
    }),
    sessions: testDouble<AuthOptions['sessions']>({
      endByDevice: async (deviceId: string, userId?: string | null) => { endedCalls.push([deviceId, userId]); },
      endByToken: async () => {},
    }),
  });
  await authService.logout('tok-user-a');
  assert.deepEqual(endedCalls, [['shared-tv', '11111111-1111-1111-1111-111111111111']]);
  endedCalls.length = 0;
  await authService.revokeUserTokens('11111111-1111-1111-1111-111111111111');
  assert.deepEqual(endedCalls, [['shared-tv', '11111111-1111-1111-1111-111111111111']]);

  const jobs = new TranscodeJobs();
  let stopped = 0;
  const userA = '11111111-1111-1111-1111-111111111111';
  const userB = '22222222-2222-2222-2222-222222222222';
  jobs.register(
    { options: { DeviceId: 'shared-tv', PlaySessionId: 'ps-a', PlaybackUserId: userA }, active: true },
    { describe: () => ({} as never), stop: () => { stopped++; } },
  );
  await assert.rejects(jobs.stop('shared-tv', 'ps-a', { userId: userB, isAdmin: false }), { status: 403 });
  assert.equal(stopped, 0);
  await jobs.stop('shared-tv', 'ps-a', { userId: userA, isAdmin: false });
  assert.equal(stopped, 1);
  await jobs.stop('shared-tv', 'ps-a', { userId: userB, isAdmin: true });
  assert.equal(stopped, 2);
});

test('SEC-6: playlist path boundary rejects sibling prefix roots and SyncPlayGroup.create filters unauthorized NowPlayingQueue entries', async () => {
  const { isWithinPlaylistRoot } = await import('../../plugins/playlist-items/index.js');
  const { ordinalIgnoreCaseKey } = await import('../../src/storage/ordinal-comparer.js');
  const { SyncPlayGroup } = await import('../../src/syncplay/group.js');

  assert.equal(isWithinPlaylistRoot(ordinalIgnoreCaseKey('/media/song.mp3'), '/media'), true);
  assert.equal(isWithinPlaylistRoot(ordinalIgnoreCaseKey('/media/sub/song.mp3'), '/media/'), true);
  assert.equal(isWithinPlaylistRoot(ordinalIgnoreCaseKey('/media-secret/private.mp3'), '/media'), false);
  assert.equal(isWithinPlaylistRoot(ordinalIgnoreCaseKey('/media/../other/private.mp3'), '/media'), false);
  assert.equal(isWithinPlaylistRoot(ordinalIgnoreCaseKey('/media\\other/file.mp3'), '/media'), false);
  assert.equal(isWithinPlaylistRoot(ordinalIgnoreCaseKey('/media/file.mp3'), ''), false);
  assert.equal(isWithinPlaylistRoot(ordinalIgnoreCaseKey('D:\\Media\\song.mp3'), 'D:\\Media'), true);
  assert.equal(isWithinPlaylistRoot(ordinalIgnoreCaseKey('D:/Media/song.mp3'), 'D:\\Media\\'), true);
  assert.equal(isWithinPlaylistRoot(ordinalIgnoreCaseKey('D:/Media/../Other/song.mp3'), 'D:\\Media'), false);
  assert.equal(isWithinPlaylistRoot(ordinalIgnoreCaseKey('D:\\Media-Secret\\private.mp3'), 'D:\\Media'), false);
  assert.equal(isWithinPlaylistRoot(ordinalIgnoreCaseKey('/anything.mp3'), '/'), true);

  const allowedItem = '11111111111111111111111111111111';
  const forbiddenItem = '22222222222222222222222222222222';
  const group = new SyncPlayGroup({
    name: 'Restricted',
    access: async (_userId, ids) => ids.every(id => id === allowedItem),
    item: async id => ({ Id: id, RunTimeTicks: 1000n }),
    send: () => {},
  });
  await group.create(
    {
      Id: 'sess-1',
      UserId: '33333333333333333333333333333333',
      UserName: 'Alice',
      NowPlayingQueue: [{ Id: allowedItem }, { Id: forbiddenItem }],
      PlayState: { PositionTicks: 0n, IsPaused: false },
    },
    { Id: allowedItem, RunTimeTicks: 1000n },
  );
  assert.deepEqual(group.queue.playlist.map(entry => entry.ItemId), [allowedItem]);
});
