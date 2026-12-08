import assert from 'node:assert/strict';
import test from 'node:test';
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

test('S-7: /Storage/Configuration redacts inline secrets on GET and restores sentinel on POST', async () => {
  let stored: Record<string, unknown> = {
    instances: [{ id: 'dav', type: 'webdav', config: { baseUrl: 'https://dav.example', password: 'super-secret-password', credentialRef: 'ENV_VAR' } }],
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
        bindPath: () => {},
      },
    },
  );
  const getHandler = routes.get('GET /Storage/Configuration')!;
  const postHandler = routes.get('POST /Storage/Configuration')!;
  const response = await getHandler({}) as { instances: Array<{ config: Record<string, string> }> };
  assert.equal(response.instances[0].config.password, '[REDACTED]');
  assert.equal(response.instances[0].config.credentialRef, 'ENV_VAR');

  response.instances[0].config.baseUrl = 'https://dav2.example';
  const updated = await postHandler({ body: response }) as { instances: Array<{ config: Record<string, string> }> };
  assert.equal(updated.instances[0].config.password, '[REDACTED]');
  assert.equal((stored.instances as Array<{ config: Record<string, string> }>)[0].config.password, 'super-secret-password');
  assert.equal((stored.instances as Array<{ config: Record<string, string> }>)[0].config.baseUrl, 'https://dav2.example');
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
