import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { createTestRuntime, type TestRuntime } from '../helpers/runtime.ts';

export const requiredValidationServices = ['postgres'];

interface Frame {
  MessageType: string;
  Data: { Id: string; Name: string; Policy: Record<string, unknown>; Configuration: Record<string, unknown> };
}

test('direct account writes notify only the affected clients with the appropriate committed projection', {
  timeout: 90000,
}, async t => {
  const temp = await realpath(tmpdir());
  const home = await mkdtemp(path.join(temp, 'mm-account-notices-'));
  const database = await createPostgresTestDatabase(null, 'account_notices');
  const sockets: WebSocket[] = [];
  let server: TestRuntime | undefined;
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    try { await server?.close(); }
    finally {
      try { await dropPostgresTestDatabase(database); }
      finally {
        assert.equal(path.dirname(home), temp);
        assert.ok(path.basename(home).startsWith('mm-account-notices-'));
        await rm(home, { recursive: true, force: true });
      }
    }
  });
  const runtime = server = await createTestRuntime({ database, serverId: randomUUID().replaceAll('-', ''),
    configuration: { IsStartupWizardCompleted: true }, programDataPath: home, configurationDirectoryPath: path.join(home, 'config') });
  const origin = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port;
  const admin = (await runtime.apiKeys.create('Account notification checks')).AccessToken;
  const password = randomUUID();
  const target = await runtime.users.createUser({ Name: 'Reading room', Password: password });
  const unrelated = await runtime.users.createUser({ Name: 'Other room', Password: password });
  await runtime.users.updatePolicy(unrelated.Id, { ...unrelated.Policy, IsAdministrator: true });
  const endpoint = '/Users/' + target.Id;
  const request = (suffix = '', body?: object, emby = false, revision?: string) =>
    fetch(origin + (emby ? '/emby' : '') + endpoint + suffix, {
      method: body ? 'POST' : 'GET', signal: t.signal,
      headers: { Authorization: (emby ? 'Emby Client="Emby Web"' : 'MediaBrowser Client="Jellyfin Web"') + ', Token="' + admin + '"',
        'Content-Type': 'application/json', ...(revision && { 'If-Match': revision }) },
      body: body && JSON.stringify(body),
    });
  const open = async (username: string, emby = false) => {
    const device = randomUUID();
    const login = await runtime.authentication.login({ Username: username, Pw: password },
      { Client: emby ? 'Emby Web' : 'Jellyfin Web', Device: 'Screen', Version: '1', DeviceId: device });
    const url = new URL(emby ? '/embywebsocket' : '/socket', origin.replace(/^http/u, 'ws'));
    url.searchParams.set(emby ? 'api_key' : 'ApiKey', login.AccessToken);
    url.searchParams.set('deviceId', device);
    const socket = new WebSocket(url);
    sockets.push(socket);
    const frames: Frame[] = [];
    socket.on('message', data => frames.push(JSON.parse(data.toString())));
    const next = async (type: string) => {
      const signal = AbortSignal.any([t.signal, AbortSignal.timeout(10000)]);
      while (!frames.some(entry => entry.MessageType === type)) await once(socket, 'message', { signal });
      return frames.splice(frames.findIndex(entry => entry.MessageType === type), 1)[0].Data;
    };
    await next('ForceKeepAlive');
    return { next, session: login.SessionInfo.Id, frames, subscribe() {
      for (const MessageType of ['ScheduledTasksInfoStart', 'ActivityLogEntryStart']) {
        socket.send(JSON.stringify({ MessageType, Data: '0,1000' }));
      }
    }, async check() {
      socket.send(JSON.stringify({ MessageType: 'KeepAlive' }));
      await next('KeepAlive');
      assert.deepEqual(frames.map(entry => entry.MessageType).filter(name => name.startsWith('User')), []);
    } };
  };
  const jf = await open(target.Name), emby = await open(target.Name, true), other = await open(unrelated.Name);
  const review = await request();
  const revision = review.headers.get('etag');
  assert.ok(revision);
  const initial = await review.json();
  assert.equal((await request('/Configuration/Partial', { IntroSkipMode: 'ShowButton', ResumeRewindSeconds: 12,
    AudioLanguagePreference: 'fra' }, true)).status, 204);
  const preferences = await emby.next('UserConfigurationUpdated');
  assert.equal(preferences.Id, target.Id);
  assert.equal(preferences.Configuration.ResumeRewindSeconds, 12);
  assert.equal(preferences.Configuration.IntroSkipMode, 'ShowButton');
  assert.equal(preferences.Configuration.AudioLanguagePreference, 'fra');
  const policy = { ...initial.Policy, RemoteClientBitrateLimit: 7000000, EnableLyricManagement: true };
  assert.equal((await request('/Policy', policy, false, revision)).status, 412);
  await Promise.all([jf.check(), emby.check(), other.check()]);
  assert.equal((await request('/Policy', policy)).status, 204);
  const changed = await jf.next('UserUpdated'), applied = await emby.next('UserPolicyUpdated');
  for (const user of [changed, applied]) {
    assert.equal(user.Id, target.Id);
    assert.equal(user.Policy.RemoteClientBitrateLimit, 7000000);
    assert.equal(user.Policy.EnableLyricManagement, false);
    assert.equal('Password' in user, false);
    assert.equal('RowVersion' in user, false);
  }
  assert.equal('IntroSkipMode' in changed.Configuration, false);
  assert.equal(applied.Configuration.IntroSkipMode, 'ShowButton');
  const rename = { ...initial, Name: 'West room', Configuration: { ...initial.Configuration, AudioLanguagePreference: 'jpn' } };
  assert.equal((await request('', rename)).status, 204);
  const named = await jf.next('UserUpdated'), refreshed = await emby.next('UserUpdated');
  assert.equal(named.Name, rename.Name);
  assert.equal(named.Configuration.AudioLanguagePreference, 'fra');
  assert.equal(refreshed.Name, rename.Name);
  assert.equal(refreshed.Configuration.AudioLanguagePreference, 'jpn');
  assert.equal(refreshed.Configuration.ResumeRewindSeconds, 12);
  assert.equal((await request('', rename)).status, 204);
  assert.equal((await emby.next('UserConfigurationUpdated')).Name, rename.Name);
  const language = { ...rename.Configuration, AudioLanguagePreference: 'eng' };
  assert.equal((await request('/Configuration', language)).status, 204);
  assert.equal((await emby.next('UserConfigurationUpdated')).Configuration.AudioLanguagePreference, 'eng');
  assert.equal((await (await request()).json()).Configuration.AudioLanguagePreference, 'eng');
  assert.equal((await request('', { ...rename, Name: unrelated.Name })).status, 400);
  await Promise.all([jf.check(), emby.check(), other.check()]);
  // A role is not the lifetime of the authenticated connection. Keep the
  // sockets open for both notices, but immediately withdraw elevated feeds.
  const role = async (enabled: boolean) => {
    assert.equal((await request('/Policy', { ...policy, IsAdministrator: enabled })).status, 204);
    assert.equal((await jf.next('UserUpdated')).Policy.IsAdministrator, enabled);
    assert.equal((await emby.next('UserPolicyUpdated')).Policy.IsAdministrator, enabled);
  };
  await role(true);
  jf.subscribe();
  emby.subscribe();
  await Promise.all([jf.check(), emby.check()]);
  await role(false);
  other.subscribe();
  await Promise.all([jf.check(), emby.check(), other.check()]);
  for (const client of [jf, emby, other]) client.frames.length = 0;
  const cleanup = (await runtime.tasks.list()).find(task => task.Key === 'DeleteCacheFiles');
  assert.ok(cleanup);
  await runtime.tasks.execute(cleanup.Id);
  assert.ok(Array.isArray(await other.next('ScheduledTasksInfo')));
  await other.next('ScheduledTaskEnded');
  const member = await runtime.users.createUser({ Name: 'Additional viewer', Password: randomUUID() });
  await other.next('ActivityLogEntry');
  for (const client of [jf, emby]) {
    await client.check();
    assert.deepEqual(client.frames.map(frame => frame.MessageType)
      .filter(type => ['ActivityLogEntry', 'ScheduledTasksInfo', 'ScheduledTaskEnded'].includes(type)), []);
  }
  await runtime.sessions.addUser(other.session, member.Id);
  const removal = await fetch(origin + '/Users/' + member.Id, { method: 'DELETE', signal: t.signal,
    headers: { Authorization: 'MediaBrowser Client="Jellyfin Web", Token="' + admin + '"' } });
  assert.equal(removal.status, 204);
  assert.equal(await other.next('UserDeleted'), member.Id);
  assert.equal(await runtime.users.getUser(member.Id), null);
  await Promise.all([jf.check(), emby.check(), other.check()]);
});
