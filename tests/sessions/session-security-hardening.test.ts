import { testDouble } from '../helpers/test-double.ts';
import { fixtureObject } from '../helpers/required-fixture.ts';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import type { SessionStore } from '../../src/sessions/session-contracts.js';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { NetworkService } from '../../src/network/network-service.js';
import { SessionService } from '../../src/sessions/service.js';
import { DefaultPasswordResetProvider } from '../../src/users/password-reset-service.js';
import { SyncPlayService } from '../../src/syncplay/service.js';
import { createTestApplication } from '../helpers/application.ts';
import { HttpResult } from '../../src/http/binding.js';

test('NetworkService rejects unspecified DNS results and normalizes IPv4-mapped IPv6 before family check', async t => {
  const service = new NetworkService({
    getNetworkConfiguration: () => testDouble<NonNullable<import('../../src/network/network-service.js').NetworkConfiguration>>(({
      EnableIPv4: false, EnableIPv6: true, KnownProxies: ['proxy.example'],
      LocalNetworkSubnets: [], LocalNetworkAddresses: [], RemoteIPFilter: [],
      PublishedServerUriBySubnet: [], VirtualInterfaceNames: [], IgnoreVirtualInterfaces: false,
      EnableRemoteAccess: true, IsRemoteIPFilterBlacklist: false
    })),
    getInterfaces: () => [{ address: '::1', prefixLength: 128, name: 'lo', index: 0 }],
    lookup: async () => [
      { address: '0.0.0.0', family: 4 },
      { address: '::', family: 6 },
      { address: '::ffff:0.0.0.0', family: 6 },
      { address: '::ffff:192.0.2.10', family: 6 },
      { address: '2001:db8::5', family: 6 }
    ]
  });
  t.after(() => service.close());
  await service.initialize();
  // Unspecified IPv4/IPv6 and IPv4-mapped addresses (when EnableIPv4=false) must NOT be trusted.
  const spoofedV4 = service.getRequestInfo({ headers: { 'x-forwarded-for': '127.0.0.1' }, socket: { remoteAddress: '198.51.100.7' } });
  assert.equal(spoofedV4.remoteEndPoint, '198.51.100.7');
  const spoofedV6 = service.getRequestInfo({ headers: { 'x-forwarded-for': '::1' }, socket: { remoteAddress: '2001:db8::99' } });
  assert.equal(spoofedV6.remoteEndPoint, '2001:db8::99');
  // Legitimate resolved IPv6 proxy is still trusted as a /128 host.
  const validProxy = service.getRequestInfo({ headers: { 'x-forwarded-for': '2001:db8::42' }, socket: { remoteAddress: '2001:db8::5' } });
  assert.equal(validProxy.remoteEndPoint, '2001:db8::42');
});

test('SessionService prevents stale automated progress from resurrecting stopped playback and redacts non-admin details', async t => {
  let now = new Date('2025-01-01T00:00:00Z');
  const itemId = '11111111-1111-1111-1111-111111111111';
  const userId = '22222222-2222-2222-2222-222222222222';
  const user = { Id: userId, Username: 'Viewer', MaxActiveSessions: 2, Policy: { IsAdministrator: false, EnableMediaPlayback: true } };
  const database = testDouble<PostgresDatabase>({ rows: async () => [], update: async () => 1n });
  const store: SessionStore<PostgresDatabase> = { run: async fn => fn(database), transaction: async fn => fn(database) };
  const movie = { Id: itemId, Type: 'Movie', Path: '/secret/movie.mkv', RunTimeTicks: 3600_0000000n };
  let playbackCalls = 0;
  const sessions = new SessionService({
    store,
    users: { getUser: async () => user, canAccessDevice: () => true },
    library: testDouble<import('../../src/sessions/session-contracts.js').SessionLibrary>({
      getItemRecord: async () => movie,
      getItemDto: async (item) => ({ Id: item.Id, Name: 'Movie', Path: movie.Path, RunTimeTicks: item.RunTimeTicks })
    }),
    userData: { playback: async () => { playbackCalls++; return false; }, versions: async () => [] },
    serverId: 'test-server',
    clock: () => now,
    automaticProgress: false
  });
  sessions.playbackJobs = { getTranscodingInfo: () => ({ HardwareAccelerationType: 'nvenc', IsVideoDirect: false }), hasJob: () => true, ping() {} };
  t.after(() => sessions.close());

  const session = await sessions.logActivity({ Client: 'App', DeviceId: 'dev1', Version: '1', User: user, Token: 'tok1' });
  await sessions.playbackStart(session.Id, { ItemId: itemId, PositionTicks: 100_0000000n, PlaySessionId: 'ps1' });
  // Non-admin session listing must redact Path and HardwareAccelerationType.
  const viewerList = (await sessions.getSessions({ User: user, IsApiKey: false }) as (import('../../src/sessions/session-contracts.js').SessionInfo[]) & Array<{ TranscodingInfo: { HardwareAccelerationType: unknown }; NowPlayingItem: unknown }>);
  assert.equal(viewerList[0].TranscodingInfo!.HardwareAccelerationType, 'none');
  assert.equal('Path' in fixtureObject(viewerList[0].NowPlayingItem), false);
  // Queue a stop followed by an old-generation automated progress check.
  await sessions.playbackStopped(session.Id, { ItemId: itemId, PositionTicks: 150_0000000n });
  await sessions.advanceProgress(session.Id, 1);
  assert.equal(sessions.getSession(session.Id).NowPlayingItem, null);
  assert.equal(playbackCalls, 2);

  // Token revocation kills sessions even if created with a different DeviceId.
  const spoofed = await sessions.logActivity({ Client: 'App', DeviceId: 'spoofed-dev', Version: '1', User: user, Token: 'tok1' });
  assert.ok(sessions.getSession(spoofed.Id));
  await sessions.endByToken('tok1');
  assert.throws(() => sessions.getSession(spoofed.Id), { status: 404 });
});

test('DefaultPasswordResetProvider writes reset files atomically and fails closed on malformed null Pin entries', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-pwreset-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let changed: { id: unknown; pw: unknown } | undefined;
  const users = {
    getUserByName: async (name: null | string) => name == null ? null : { Id: 'u1', Username: name },
    changePassword: async <Value>(id: Value, pw: unknown) => { changed = { id, pw }; }
  };
  const provider = new DefaultPasswordResetProvider({ users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof DefaultPasswordResetProvider>[0]>["users"]>>(users), programDataPath: root, now: () => new Date('2025-01-01T00:00:00Z') });
  const started = await provider.start({ Id: 'u1', Username: 'Alice' }, 'Alice', true);
  const saved = JSON.parse(await (await import('node:fs/promises')).readFile(started.PinFile!, 'utf8'));
  const redeemed = await provider.redeem(saved.Pin);
  assert.deepEqual(redeemed, { Success: true, UsersReset: ['Alice'] });
  assert.deepEqual(changed, { id: 'u1', pw: saved.Pin });
  await writeFile(path.join(root, 'passwordreset-broken.json'), JSON.stringify({
    Pin: null, UserName: null, PinFile: null, ExpirationDate: '2099-01-01T00:00:00Z'
  }));
  await assert.rejects(() => provider.redeem('12-34-56-78'), TypeError);
});

test('SyncPlayService does not leak group membership when a session ends during async join', async t => {
  const activeSessions = new Set(['s1', 's2']);
  const releaseUser = Promise.withResolvers<void>();
  const listeners = new Map();
  const sessions = {
    on(event: unknown, fn: unknown) { listeners.set(event, fn); },
    off() {},
    getSession(id: string) { if (!activeSessions.has(id)) throw Object.assign(new Error('missing'), { status: 404 }); return { Id: id }; },
    getPlaybackItem: () => null,
    sendCommand: async () => {}
  };
  const syncPlay = new SyncPlayService({
    sessions,
    users: {
      getUser: async id => {
        if (id === 'u2') await releaseUser.promise;
        return { Id: id };
      }
    },
    library: { getItemRecord: async () => null }
  });
  t.after(() => syncPlay.close());
  const group = await syncPlay.create(testDouble<import('../../src/syncplay/contracts.js').SyncPlaySession>({ Id: 's1', UserId: 'u1', UserName: 'A' }), 'Room');
  const joining = syncPlay.join({ Id: 's2', UserId: 'u2', UserName: 'B' }, group!.GroupId);
  activeSessions.delete('s2');
  listeners.get('SessionEnded')({ SessionInfo: { Id: 's2', UserId: 'u2' } });
  releaseUser.resolve();
  await joining;
  assert.equal(syncPlay.isUserActive('u2'), false);
});

test('Audio positional Static=true is treated as public and invalid static query does not bypass auth', async t => {
  const id = '11111111111111111111111111111111';
  let called;
  const app = await createTestApplication({
    configuration: { IsStartupWizardCompleted: true },
    authentication: {
      authenticate: async () => ({ IsAuthenticated: false }),
      authorize(auth) { if (!auth.IsAuthenticated) throw Object.assign(new Error('Unauthorized'), { status: 401 }); }
    },
    playback: {
      file: (_id, options) => { called = options; return new HttpResult(204); },
      remuxStream: () => new HttpResult(204)
    }
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => new Promise<Error | undefined>(resolve => app.server.close(resolve)));
  const origin = `http://127.0.0.1:${listeningPort(app.server)}`;
  // Positional Static=true on Audio should be admitted publicly without explicit ?static=true.
  const audioStatic = await fetch(`${origin}/Audio/${id}/stream.aac?params=;;;true`);
  assert.equal(audioStatic.status, 204);
  assert.equal(called!.authenticated, false);
  // Malformed static query on unauthenticated request must fail auth (401), not leak 400 binding error.
  const badStatic = await fetch(`${origin}/Videos/${id}/stream?static=notabool`);
  assert.equal(badStatic.status, 401);
});
