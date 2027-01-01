import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { portAvailable, unusedPort } from '../helpers/library-exchange-state.ts';
import { administrator } from '../web/fixtures/dashboard/administrator.mts';
import { playUniversalAudio } from '../web/fixtures/universal-audio.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres',
  'dotnet', 'jellyfinDll', 'nativeInstance'];

test('Jellyfin Web plays the same WMA on the designated server and the PostgreSQL server', { timeout: 360000 }, async t => {
  const { fixture, page, signInAt, check } = await administrator(t, undefined, 'wma');
  const media = fixture.media;
  assert.ok(media?.filename && media.item?.Id);
  const filename = media.filename, original = media.files[media.name];
  assert.ok(original);
  const digest = async () => createHash('sha256').update(await readFile(filename)).digest('hex');
  assert.equal(await digest(), original.sha256);
  const current = await currentNativeReference();
  const root = await mkdtemp(path.join(tmpdir(), 'web-hls-reference-'));
  const referenceRoot = path.join(root, 'instance');
  const port = await unusedPort(), origin = 'http://127.0.0.1:' + port;
  let native: ReturnType<typeof current.start> | undefined;
  const headers = { Authorization: 'MediaBrowser Token="' + current.accessToken + '"', 'Content-Type': 'application/json' };
  const request = async (route: string, status = 200, body?: unknown) => {
    const response = await fetch(origin + route, { headers, signal: t.signal, redirect: 'error',
      ...body !== undefined && { method: 'POST', body: JSON.stringify(body) } });
    assert.equal(response.status, status, route.split('?')[0]);
    if (status !== 204) return response.json();
  };
  try {
    // Both clients use the same static Web build and browser binary. Each
    // signs in independently and navigates to the song through the UI.
    t.diagnostic(JSON.stringify({ audioSource: original, peer: 'postgres' }));
    const actual = await playUniversalAudio(t, page, fixture.origin, media.libraryName, media.item.Id);
    await actual.stop();
    await actual.verifyPlayback();

    await cp(current.sourceRoot, referenceRoot, { recursive: true });
    await mkdir(path.join(referenceRoot, 'log'), { recursive: true });
    await current.prepareClone(referenceRoot, port);
    native = current.start({ referenceRoot, outputRoot: root, label: 'web-audio', origin });
    await native.ready();
    t.diagnostic(JSON.stringify({ peer: 'designated', build: current.preparation.buildIdentitySha256 }));
    await request('/Library/VirtualFolders?collectionType=music&refreshLibrary=false&name=' + encodeURIComponent(media.libraryName),
      204, { LibraryOptions: { PathInfos: [{ Path: path.dirname(filename) }], EnableRealtimeMonitor: false,
        EnableInternetProviders: false, EnableLUFSScan: false,
        TypeOptions: ['Audio', 'MusicAlbum', 'MusicArtist'].map(Type => ({ Type, MetadataFetchers: [], ImageFetchers: [] })) } });
    await request('/Library/Refresh', 204, {});
    let track: string | undefined;
    for (let attempt = 0; attempt < 180; attempt++) {
      const { Items } = await request('/Items?Recursive=true&IncludeItemTypes=Audio&Fields=Path,MediaStreams');
      const matches = Items.filter((item: { Path?: string }) => item.Path && path.relative(filename, item.Path) === '');
      assert.ok(matches.length <= 1);
      if (matches[0]?.MediaStreams?.some((stream: { Type: string; Codec: string }) =>
        stream.Type === 'Audio' && stream.Codec === 'wmav2')) {
        track = matches[0].Id;
        break;
      }
      await delay(500, undefined, { signal: t.signal });
    }
    assert.ok(track, 'The designated server must discover the exact WMA and its codec');
    const Name = 'Web_' + randomUUID().slice(0, 8), Password = randomUUID();
    fixture.secrets.add(Password);
    const user = await request('/Users/New', 200, { Name, Password });
    await request('/Users/' + user.Id + '/Policy', 204, { ...user.Policy, IsAdministrator: true });
    const reference = await signInAt(origin, Name, Password, user.Id, true);
    assert.notEqual(reference.page.context(), page.context());
    const expected = await playUniversalAudio(t, reference.page, origin, media.libraryName, track);
    await expected.stop();
    await expected.verifyPlayback();
    assert.deepEqual(actual.protocol, expected.protocol);
    assert.equal(await digest(), original.sha256);
    check({ audio: original, actual: actual.protocol, expected: expected.protocol });
    await reference.page.close();
  } finally {
    try {
      if (native) {
        const stopped = await native.stop(async () => (await fetch(origin + '/System/Shutdown', {
          method: 'POST', headers, redirect: 'error',
        })).status, () => portAvailable(port));
        assert.ok(stopped.cleanShutdown && stopped.pidGone && stopped.portAvailable, JSON.stringify(stopped));
      }
    } finally {
      try { await current.finish(); } finally { await rm(root, { force: true, recursive: true }); }
    }
  }
});
