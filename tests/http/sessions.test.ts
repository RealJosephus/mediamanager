import { fixtureObject, requireFixture, fixtureValue } from '../helpers/required-fixture.ts';


import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import type { PluginPlaybackEvent } from '@mediamanager/plugin-sdk/plugin-context';
import { fixturePackage } from '../plugins/fixture.ts';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { tableDefinition } from '../../src/database/model.js';
import { createTestRuntime } from '../helpers/runtime.ts';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { parsePlayedDate } from '../../src/http/date-binding.js';
import { nativeGuid, wireGuid } from '../../src/users/native.js';

test('played-date binding retains CLR whitespace, repeated era markers and trailing NULs', () => {
  const options = { offsetMinutes: () => 0 };
  assert.equal(parsePlayedDate('\u0085AD A.D. 2025-03-26\u3000\0\0', options), '2025-03-26T00:00:00.0000000Z');
  assert.equal(parsePlayedDate('\u0085\u3000', options), undefined);
  assert.throws(() => parsePlayedDate('\ufeff2025-03-26', options), { status: 400 });
});
import dateOracle from '../sessions/fixtures/date-binding.json' with { type: 'json' };
import { createPostgresTestDatabase } from '../database/postgres-fixture.ts';

test('native LegacyDateTimeModelBinder and SQLite UTC conversion differential', () => {
  const now = new Date(dateOracle.now.slice(0, 19));
  for (const entry of dateOracle.cases) {
    const query = new URLSearchParams(entry.values.map(value => ['datePlayed', value]));
    if (!entry.valid) assert.throws(() => parsePlayedDate(query, { now, offsetMinutes: () => -480 }), { status: 400, errors: { datePlayed: [`The value '${entry.values[0]}' is not valid.`] } }, JSON.stringify(entry));
    else assert.equal(parsePlayedDate(query, { now, offsetMinutes: () => -480 }) ?? null, entry.stored ? `${entry.stored.replace(' ', 'T')}Z` : null, JSON.stringify(entry));
  }
  assert.equal(parsePlayedDate(new URLSearchParams('datePlayed=invalid&DATEPLAYED=20260926120000')), undefined);
});

const itemId = '22222222-2222-2222-2222-222222222222';
function nativeItem() {
  const row = Object.fromEntries(tableDefinition('BaseItems').columns.map(column => [column.name,
    column.clrType.replace('?', '') === 'DateTime' ? '2026-09-26 00:00:00.0000000' : column.nullable ? null : column.clrType === 'bool' ? false : column.type === 'TEXT' ? '' : column.clrType === 'long' ? 0n : 0] as const));
  return { ...row, Id: itemId, Type: 'MediaBrowser.Controller.Entities.Movies.Movie', Name: 'HTTP Movie', CleanName: 'http movie', SortName: 'http movie', Data: '{}', MediaType: 'Video', RunTimeTicks: 9223372036854775000n, Path: 'Z:\\Isolated\\movie.mkv', IsFolder: false };
}

test('real runtime HTTP binds session bodies and user data without losing Int64 or accepting cross-user control', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES
}, async t => {
  const temporaryRoot = await realpath(tmpdir());
  const stateRoot = await mkdtemp(path.join(temporaryRoot, 'mediamanager-session-data-'));
  t.after(async () => {
    assert.equal(path.dirname(stateRoot), temporaryRoot);
    assert.ok(path.basename(stateRoot).startsWith('mediamanager-session-data-'));
    await rm(stateRoot, { recursive: true, force: true });
  });
  const database = await createPostgresTestDatabase(t, 'http_session_data');
  const observed: PluginPlaybackEvent[] = [];
  const runtime = await createTestRuntime({ database, configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true }, serverId: 'http-test',
    pluginOptions: { options: { listener: { capture(event: PluginPlaybackEvent) { observed.push(event); } } } },
    programDataPath: path.join(stateRoot, 'program'), configurationDirectoryPath: path.join(stateRoot, 'config') });
  runtime.sessions.automaticProgress = false;
  try {
    const listener = await fixturePackage(stateRoot, { id: 'listener' });
    await writeFile(path.join(listener, 'index.js'), [
      'export async function activate(context) {',
      '  await context.register("playbackObserver", { onPlayback: context.options.capture });',
      '}',
    ].join('\n'));
    assert.equal((await runtime.plugins.install(listener)).status, 'active');
    await database.insert('BaseItems', nativeItem());
    const first = await runtime.users.createUser({ Name: 'First', Password: 'test-password' });
    const second = await runtime.users.createUser({ Name: 'Second', Password: 'test-password' });
    const origin = `http://127.0.0.1:${runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port}`;
    async function call(route: string, { token, body, method = body ? 'POST' : 'GET', deviceId = 'shared-device' }: { token?: unknown; body?: unknown; method?: string; deviceId?: string } = {}) {
      const response = await fetch(origin + route, { method, headers: { Authorization: `MediaBrowser Client="HttpTest", Device="Device", DeviceId="${deviceId}", Version="1"${token ? `, Token="${token}"` : ''}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: stringifyNativeJson(body) } : {}) });
      const text = await response.text();
      return { status: response.status, body: text && response.headers.get('content-type')?.includes('json') ? parseLosslessJson(text) : text };
    }
    const login = await call('/Users/AuthenticateByName', { body: { username: 'First', pw: 'test-password' } });
    const other = await call('/Users/AuthenticateByName', { body: { username: 'Second', pw: 'test-password' } });
    assert.equal(login.status, 200); assert.equal(other.status, 200);
    const token = (login.body! as Record<string, unknown>).AccessToken;
    assert.notEqual((fixtureValue(login.body!, "SessionInfo") as Record<string, unknown>).Id, (fixtureValue(other.body!, "SessionInfo") as Record<string, unknown>).Id, 'user identity binds sessions with the same client/device');
    const denied = await call(`/Sessions/Capabilities/Full?id=${(fixtureValue(other.body!, "SessionInfo") as Record<string, unknown>).Id}`, { token, body: { supportsMediaControl: true } });
    assert.equal(denied.status, 403);
    assert.equal((await call('/Sessions/Capabilities/Full', { token, body: { playableMediaTypes: ['Video'], supportedCommands: ['SetVolume'], supportsMediaControl: true, ignoredField: 'must-not-serialize' } })).status, 204);
    let sessions = await call('/Sessions', { token });
    assert.equal(fixtureValue(sessions, "body", "length"), 1);
    assert.deepEqual(fixtureValue(sessions, "body", "0", "Capabilities", "PlayableMediaTypes"), ['Video']);
    assert.equal(fixtureValue(sessions, "body", "0", "Capabilities", "SupportsMediaControl"), true);
    assert.equal(fixtureValue(sessions, "body", "0", "Capabilities", "SupportsPersistentIdentifier"), false, 'Full DTO uses its own false default rather than the internal model default');
    assert.equal('ignoredField' in fixtureObject(sessions.body, 0, 'Capabilities'), false);
    assert.equal((await call('/Sessions/Capabilities/Full', { token, body: { playableMediaTypes: 'Video, garbage,Audio', supportedCommands: 'SetVolume,garbage,0',
      appStoreUrl: 1, deviceProfile: { directPlayProfiles: [{ container: 'mkv', type: 'Video' }] } } })).status, 204);
    sessions = await call('/Sessions', { token });
    const capabilities = fixtureObject(sessions.body, 0, 'Capabilities');
    assert.deepEqual(capabilities.PlayableMediaTypes, ['Video', 'Audio']);
    assert.deepEqual(capabilities.SupportedCommands, ['SetVolume', 'MoveUp']);
    assert.equal(capabilities.AppStoreUrl, '1');
    assert.equal(fixtureObject(capabilities, 'DeviceProfile').MaxStreamingBitrate, 8000000);
    assert.deepEqual(fixtureObject(capabilities, 'DeviceProfile').DirectPlayProfiles, [{ Container: 'mkv', Type: 'Video' }]);
    const invalidProfile = await call('/Sessions/Capabilities/Full', { token, body: { deviceProfile: { directPlayProfiles: [{ container: 'mkv', type: 'invalid' }] } } });
    assert.equal(invalidProfile.status, 400);
    assert.deepEqual((fixtureValue(invalidProfile.body!, "errors") as Record<string, unknown>).capabilities, ['The capabilities field is required.']);
    assert.ok((fixtureValue(invalidProfile.body!, "errors") as Record<string, unknown>)['$.deviceProfile.directPlayProfiles[0].type']);
    assert.equal((await call('/Sessions/Capabilities?playableMediaTypes=Video,garbage,Audio&supportedCommands=SetVolume,garbage,0', { token, method: 'POST' })).status, 204);
    sessions = await call('/Sessions', { token });
    assert.deepEqual(fixtureValue(sessions, "body", "0", "Capabilities", "PlayableMediaTypes"), ['Video', 'Audio']);
    assert.deepEqual(fixtureValue(sessions, "body", "0", "Capabilities", "SupportedCommands"), ['SetVolume', 'MoveUp']);
    assert.equal(fixtureValue(sessions, "body", "0", "Capabilities", "SupportsPersistentIdentifier"), true);
    assert.equal((await call('/Sessions/Capabilities?playableMediaTypes=Video&playableMediaTypes=garbage&playableMediaTypes=Book&supportedCommands=SetVolume&supportedCommands=bad', { token, method: 'POST' })).status, 204);
    sessions = await call('/Sessions', { token });
    assert.deepEqual(fixtureValue(sessions, "body", "0", "Capabilities", "PlayableMediaTypes"), ['Video', 'Book']);
    assert.deepEqual(fixtureValue(sessions, "body", "0", "Capabilities", "SupportedCommands"), ['SetVolume']);
    assert.equal((await call('/Sessions/Capabilities?id=%20', { token, method: 'POST' })).status, 204);
    assert.equal((await call('/Sessions/Capabilities?supportsMediaControl=bad', { token, method: 'POST' })).status, 400);
    assert.equal((await call('/Sessions/Playing', { token, body: { itemId, positionTicks: 0n } })).status, 204);
    assert.equal((await call('/Sessions/Playing/Progress', { token, body: { itemId, positionTicks: 900719925474099301n, playMethod: 'Transcode', isPaused: true } })).status, 204);
    sessions = await call('/Sessions', { token });
    assert.equal(fixtureValue(sessions, "body", "0", "PlayState", "PositionTicks"), 900719925474099301n);
    assert.equal(fixtureValue(sessions, "body", "0", "PlayState", "PlayMethod"), 'DirectPlay');
    assert.equal(fixtureValue(sessions, "body", "0", "PlayState", "IsPaused"), true);
    assert.equal(fixtureValue(sessions, "body", "0", "NowPlayingItem", "ChannelId"), null, 'Guid.Empty converter output survives the session DTO snapshot');
    assert.equal((await call('/Sessions/Playing/Progress', { token, body: { itemId, playMethod: 'directstream', repeatMode: 1, playbackOrder: '1' } })).status, 204);
    sessions = await call('/Sessions', { token });
    assert.equal(fixtureValue(sessions, "body", "0", "PlayState", "PlayMethod"), 'DirectStream');
    assert.equal(fixtureValue(sessions, "body", "0", "PlayState", "RepeatMode"), 'RepeatAll');
    assert.equal(fixtureValue(sessions, "body", "0", "PlayState", "PlaybackOrder"), 'Shuffle');
    assert.equal((await call('/Sessions/Playing/Progress', { token, body: { itemId, isPaused: 'true' } })).status, 400);
    assert.equal((await call('/Sessions/Playing/Progress', { token, body: { itemId, positionTicks: 9223372036854775808n } })).status, 400);
    await setImmediate();
    assert.deepEqual(observed.map(event => event.phase), ['start', 'progress', 'progress']);
    assert.equal(observed[0]!.sessionId, fixtureValue(login.body!, 'SessionInfo', 'Id'));
    assert.deepEqual(observed[0]!.userIds, [first.Id]);
    assert.equal(observed[0]!.itemId, wireGuid(itemId));
    assert.equal(observed[0]!.runTimeTicks, 9223372036854775000n);
    assert.equal(observed[1]!.positionTicks, 900719925474099301n);
    assert.equal(observed[1]!.paused, true);
    assert.equal((await call(`/UserItems/${itemId}/UserData`, { token, body: { playbackPositionTicks: 9007199254740993n, isFavorite: true } })).status, 200);
    const data = await call(`/UserItems/${itemId}/UserData`, { token });
    assert.equal(data.status, 200); assert.equal((data.body! as Record<string, unknown>).PlaybackPositionTicks, 9007199254740993n); assert.equal((data.body! as Record<string, unknown>).IsFavorite, true);
    assert.equal((await call(`/UserItems/${itemId}/UserData`, { token, body: { isFavorite: 'false' } })).status, 400);
    assert.equal((await call(`/UserItems/${itemId}/UserData`, { token, body: { playCount: 2147483648 } })).status, 400);
    let rated = await call(`/UserItems/${itemId}/UserData`, { token, body: { playCount: '2', rating: '8.5' } });
    assert.equal((rated.body! as Record<string, unknown>).PlayCount, 2); assert.equal((rated.body! as Record<string, unknown>).Rating, 8.5); assert.equal((rated.body! as Record<string, unknown>).Likes, true);
    rated = await call(`/UserItems/${itemId}/UserData`, { token, body: { rating: 2, likes: true } });
    assert.equal((rated.body! as Record<string, unknown>).Rating, 2); assert.equal((rated.body! as Record<string, unknown>).Likes, false, 'Rating is applied after Likes regardless of JSON order');
    rated = await call(`/UserItems/${itemId}/UserData`, { token, body: { rating: null, likes: null } });
    assert.equal((rated.body! as Record<string, unknown>).Rating, 2); assert.equal((rated.body! as Record<string, unknown>).Likes, false, 'nullable update fields do not clear existing values');
    assert.equal((await call(`/UserItems/${itemId}/UserData`, { token, body: { rating: 10.01 } })).status, 400);
    rated = await call(`/UserItems/${itemId}/Rating?likes=true`, { token, method: 'POST' });
    assert.equal((rated.body! as Record<string, unknown>).Rating, 10); assert.equal((rated.body! as Record<string, unknown>).Likes, true);
    rated = await call(`/UserItems/${itemId}/Rating`, { token, method: 'POST' });
    assert.equal('Rating' in fixtureObject(rated.body), false); assert.equal('Likes' in fixtureObject(rated.body), false, 'missing likes clears the personal rating');
    await call(`/UserItems/${itemId}/Rating?likes=false`, { token, method: 'POST' });
    rated = await call(`/UserItems/${itemId}/Rating`, { token, method: 'DELETE' });
    assert.equal('Rating' in fixtureObject(rated.body), false); assert.equal('Likes' in fixtureObject(rated.body), false);
    assert.equal((await call(`/Users/${second.Id}/FavoriteItems/${itemId}`, { token, method: 'POST' })).status, 403);
    const userRoute = `/emby/Users/${first.Id}`;
    const post = (route: string) => call(route, { token, method: 'POST' });
    const rating = `${userRoute}/Items/${itemId}/Rating`;
    await post(rating + '?Likes=true');
    assert.equal('Likes' in fixtureObject((await post(rating + '/Delete')).body), false);
    assert.equal((await post(`/emby/Users/${second.Id}/FavoriteItems/${itemId}/Delete`)).status, 403);
    assert.equal((await post(`/emby/Users/${second.Id}/TrackSelections/audio/Delete`)).status, 403);
    for (const [action, field] of [['FavoriteItems', 'IsFavorite'], ['PlayedItems', 'Played']] as const) {
      const target = `${userRoute}/${action}/${itemId}`;
      assert.equal((await post(target)).status, 200);
      assert.equal((await runtime.userData.get(first.Id, itemId))![field], true);
      assert.equal((await post(target + '/Delete')).status, 200);
      assert.equal((await runtime.userData.get(first.Id, itemId))![field], false);
    }
    const where = { ItemId: itemId, UserId: nativeGuid(first.Id) };
    await database.updateWhere('UserData', where, { AudioStreamIndex: 2, SubtitleStreamIndex: 3 });
    const clearAudio = '/Users/' + first.Id + '/TrackSelections/audio';
    const authorization = { Authorization: `MediaBrowser Client="HttpTest", Device="Device", DeviceId="shared-device", Version="1", Token="${token}"` };
    const conditional = (tag: string) => fetch(origin + clearAudio + '/Delete', {
      method: 'POST', headers: { ...authorization, 'If-Match': tag },
    });
    assert.equal((await conditional('"stale-account"')).status, 412);
    assert.equal((await call(clearAudio, { token, method: 'DELETE' })).status, 404);
    assert.equal((await call('/emby' + clearAudio, { method: 'DELETE' })).status, 401);
    assert.deepEqual(await post(userRoute + '/TrackSelections/subtitle/Delete'),
      { status: 400, body: 'Unrecognized track type: subtitle' });
    assert.deepEqual(await call(userRoute + '/TrackSelections/video', { token, method: 'DELETE' }),
      { status: 400, body: 'Unrecognized track type: video' });
    assert.equal((await call('/emby/Users/' + second.Id + '/TrackSelections/audio', { token, method: 'DELETE' })).status, 403);
    assert.equal((await database.rows('UserData', { where }))[0].SubtitleStreamIndex, 3);
    assert.equal((await post(userRoute + '/TrackSelections/subtitles/Delete')).status, 204);
    const tracks = (await database.rows('UserData', { where }))[0];
    assert.equal(tracks.SubtitleStreamIndex, null);
    assert.equal(tracks.AudioStreamIndex, 2);
    assert.equal((await post(userRoute + '/TrackSelections/audio/Delete')).status, 204);
    assert.equal((await database.rows('UserData', { where }))[0].AudioStreamIndex, null);
    await database.updateWhere('UserData', where, { AudioStreamIndex: 2, SubtitleStreamIndex: -1 });
    const owner = await fetch(origin + '/Users/' + first.Id, { headers: authorization });
    assert.equal(owner.status, 200);
    await owner.body?.cancel();
    const tag = owner.headers.get('etag');
    assert.ok(tag);
    assert.equal((await conditional(tag)).status, 204);
    const updated = (await database.rows('UserData', { where }))[0];
    assert.equal(updated.AudioStreamIndex, null);
    assert.equal(updated.SubtitleStreamIndex, -1);
    assert.equal((await call(userRoute + '/TrackSelections/subtitles', { token, method: 'DELETE' })).status, 204);
    assert.equal((await database.rows('UserData', { where }))[0].SubtitleStreamIndex, null);
    assert.equal((await post('/emby/Videos/ActiveEncodings/Delete?deviceId=shared-device')).status, 204);
    assert.equal((await post('/emby/Videos/ActiveEncodings/Delete')).status, 400);
    assert.equal((await call('/Sessions/Playing/Stopped', { token, body: { itemId, positionTicks: -1n } })).status, 400);
    assert.equal((await call(`/Sessions/${(fixtureValue(login.body!, "SessionInfo") as Record<string, unknown>).Id}/User/${second.Id}`, { token, method: 'POST' })).status, 403);
    await runtime.users.updatePolicy(first.Id, { ...requireFixture(await runtime.users.getUser(first.Id), 'persisted test user').Policy, IsAdministrator: true });
    assert.equal((await call(`/Sessions/${(fixtureValue(login.body!, "SessionInfo") as Record<string, unknown>).Id}/User/${second.Id}`, { token, method: 'POST' })).status, 204);
    sessions = await call('/Sessions', { token });
    assert.equal(fixtureValue((sessions.body! as Array<Record<string, unknown>>).find((session) => session.Id === (fixtureValue(login.body!, "SessionInfo") as Record<string, unknown>).Id), "AdditionalUsers", 0, "UserId"), second.Id);
    assert.equal((await call(`/UserPlayedItems/${itemId}?datePlayed=20260230000000`, { token, method: 'POST' })).status, 400);
    assert.equal((await call(`/UserPlayedItems/${itemId}?datePlayed=20260926123000`, { token, method: 'POST' })).status, 200);
    assert.equal((await runtime.userData.get(second.Id, itemId))!.Played, true);
    assert.equal((await runtime.userData.get(second.Id, itemId))!.LastPlayedDate, '2026-09-26T12:30:00.0000000Z');
    const shared = String(fixtureValue(login.body!, "SessionInfo", "Id"));
    const lookup = runtime.userData.requireItem.bind(runtime.userData);
    let replaced = false;
    runtime.userData.requireItem = async (viewer, entry) => {
      const item = await lookup(viewer, entry);
      if (wireGuid(viewer) === second.Id) {
        runtime.userData.requireItem = lookup;
        await runtime.sessions.removeUser(shared, second.Id);
        await runtime.sessions.addUser(shared, second.Id);
        replaced = true;
      }
      return item;
    };
    try { assert.equal((await call(`/UserPlayedItems/${itemId}`, { token, method: 'DELETE' })).status, 200); }
    finally { runtime.userData.requireItem = lookup; }
    assert.equal(replaced, true);
    assert.equal(runtime.sessions.getSession(shared).AdditionalUsers.length, 1);
    assert.equal((await runtime.userData.get(first.Id, itemId))!.Played, false);
    assert.equal((await runtime.userData.get(second.Id, itemId))!.Played, true);
    assert.equal((await call(`/Sessions/${(fixtureValue(login.body!, "SessionInfo") as Record<string, unknown>).Id}/User/${second.Id}`, { token, method: 'DELETE' })).status, 204);
    assert.equal((await call(`/UserPlayedItems/${itemId}`, { token, method: 'DELETE' })).status, 200);
    assert.equal((await runtime.userData.get(first.Id, itemId))!.Played, false);
    assert.equal((await runtime.userData.get(second.Id, itemId))!.Played, true);
    for (const [date, expected] of [
      ['2026-09-26T12:34:56.1234567+08:00', '2026-09-26T04:34:56.1234567Z'],
      ['2026-09-26T12:34:56.12345675Z', '2026-09-26T12:34:56.1234568Z'],
      ['2026-09-26T12:34:56.99999999Z', '2026-09-26T12:34:57.0000000Z'],
      ['Sat, 26 Sep 2026 12:34:56 GMT', '2026-09-26T12:34:56.0000000Z'],
    ] satisfies [unknown, unknown][]) {
      const played = await call(`/UserPlayedItems/${itemId}?datePlayed=${encodeURIComponent(date)}`, { token, method: 'POST' });
      assert.equal(played.status, 200, date);
      assert.equal((played.body! as Record<string, unknown>).LastPlayedDate, expected, date);
      assert.equal(((await call(`/UserItems/${itemId}/UserData`, { token })).body! as Record<string, unknown>).LastPlayedDate, expected);
      const row = (await database.rows('UserData', { where: { ItemId: itemId } })).find(row => row.UserId.replaceAll('-', '').toLowerCase() === first.Id);
      assert.equal(row!.LastPlayedDate, expected.replace('T', ' ').replace(/0*Z$/, '').replace(/\.$/, ''));
    }
    assert.equal((await call(`/UserPlayedItems/${itemId}?datePlayed=bad&DATEPLAYED=also-bad`, { token, method: 'POST' })).status, 200);
    assert.equal((await call(`/UserPlayedItems/${itemId}?datePlayed=bad`, { token, method: 'DELETE' })).status, 200);
    assert.equal((await call('/Sessions/Playing/Stopped', { token, body: { itemId, positionTicks: 9223372036854774999n } })).status, 204);
    await setImmediate();
    assert.equal(observed.at(-1)!.phase, 'stop');
    assert.equal(observed.at(-1)!.completed, true);
    await runtime.plugins.setEnabled('listener', false);
    const count = observed.length;
    assert.equal((await call('/Sessions/Playing', { token, body: { itemId, positionTicks: 0n } })).status, 204);
    await setImmediate();
    assert.equal(observed.length, count);
    assert.equal((await call('/Sessions/Logout', { token, method: 'POST' })).status, 204);
    assert.equal((await call('/Sessions', { token })).status, 401);
    assert.equal(requireFixture(await runtime.users.getUser(first.Id), 'persisted test user').Username, 'First');
  } finally { await runtime.close(); }
});
