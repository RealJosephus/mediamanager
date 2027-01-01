import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { startOwnedMediaProxy } from '../helpers/library-exchange-media-proxy.ts';
import { portAvailable, unusedPort } from '../helpers/library-exchange-state.ts';
import { administrator } from '../web/fixtures/dashboard/administrator.mts';
import { playHlsMovie } from '../web/fixtures/hls-movie.mts';
import { playUniversalAudio } from '../web/fixtures/universal-audio.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres',
  'dotnet', 'jellyfinDll', 'nativeInstance'];
const mediaLease = declareFileTestResource('native-media-5244');
const contentTypes = { wma: 'audio/x-ms-wma', 'audio-transcode': 'video/x-matroska', remux: 'video/x-flv', 'video-transcode': 'video/mp4' };

for (const mode of ['wma', 'audio-transcode', 'remux', 'video-transcode'] as const) {
  test('Jellyfin Web plays the same ' + mode + ' input on the designated server and the PostgreSQL server',
    { timeout: 360000 }, t => mediaLease.run(() => comparePlayback(t, mode), { signal: t.signal }));
}

async function comparePlayback(t: test.TestContext, mode: 'wma' | 'audio-transcode' | 'remux' | 'video-transcode') {
  const { fixture, page, signInAt, verifyLoginSockets, check } = await administrator(t, undefined, mode);
  const media = fixture.media;
  assert.ok(media?.filename && media.item?.Id);
  const music = mode === 'wma';
  const filename = media.filename, original = media.files[path.basename(filename)];
  assert.ok(original);
  const play = (tab: Page, address: string, id: string) => mode === 'wma'
    ? playUniversalAudio(t, tab, address, media.libraryName, id)
    : playHlsMovie(t, tab, address, media, id, mode);
  const digest = async () => createHash('sha256').update(await readFile(filename)).digest('hex');
  assert.equal(await digest(), original.sha256);
  const current = await currentNativeReference();
  const root = await mkdtemp(path.join(tmpdir(), 'web-hls-reference-'));
  const referenceRoot = path.join(root, 'instance');
  const port = await unusedPort(), origin = 'http://127.0.0.1:' + port;
  let native: ReturnType<typeof current.start> | undefined;
  let proxy: Awaited<ReturnType<typeof startOwnedMediaProxy>> | undefined;
  const headers = { Authorization: 'MediaBrowser Token="' + current.accessToken + '"', 'Content-Type': 'application/json' };
  const request = async (route: string, status = 200, body?: unknown) => {
    const response = await fetch(origin + route, { headers, signal: t.signal, redirect: 'error',
      ...body !== undefined && { method: 'POST', body: JSON.stringify(body) } });
    assert.equal(response.status, status, route.split('?')[0]);
    if (status !== 204) return response.json();
  };
  try {
    // Both clients use the same static Web build and browser binary. Each
    // signs in independently and navigates to the item through the UI.
    t.diagnostic(JSON.stringify({ mode, input: original, peer: 'postgres' }));
    const actual = await play(page, fixture.origin, media.item.Id);
    await actual.stop();
    await actual.verifyPlayback();

    await cp(current.sourceRoot, referenceRoot, { recursive: true });
    await mkdir(path.join(referenceRoot, 'log'), { recursive: true });
    await current.prepareClone(referenceRoot, port);
    // Both ffprobe and FFmpeg in the designated build open local paths
    // through LocalMediaProxy. Serve only this case's verified media bytes.
    proxy = await startOwnedMediaProxy([{ filename, contentType: contentTypes[mode], expected: original }]);
    const report = proxy.report;
    const reads = (phase: string) => report.requests.filter(entry => entry.phase === phase && entry.method === 'GET'
      && entry.filename === filename && entry.sourceSha256 === original.sha256 && (entry.bodyBytes ?? 0) > 0
      && (entry.status === 200 || entry.status === 206)).length;
    report.phase = 'scan';
    native = current.start({ referenceRoot, outputRoot: root, label: 'web-' + mode, origin });
    await native.ready();
    t.diagnostic(JSON.stringify({ peer: 'designated', build: current.preparation.buildIdentitySha256 }));
    const collection = music ? 'music' : 'movies';
    const folder = music ? path.dirname(filename) : path.dirname(path.dirname(filename));
    const types = music ? ['Audio', 'MusicAlbum', 'MusicArtist'] : ['Movie'];
    await request('/Library/VirtualFolders?collectionType=' + collection + '&refreshLibrary=false&name=' + encodeURIComponent(media.libraryName),
      204, { LibraryOptions: { PathInfos: [{ Path: folder }], EnableRealtimeMonitor: false,
        EnableInternetProviders: false, EnableLUFSScan: false,
        TypeOptions: types.map(Type => ({ Type, MetadataFetchers: [], ImageFetchers: [] })) } });
    const scan = (await request('/ScheduledTasks')).find((task: { Key: string }) => task.Key === 'RefreshLibrary');
    assert.ok(scan?.Id);
    await request('/Library/Refresh', 204, {});
    let completed = false;
    for (let attempt = 0; attempt < 180; attempt++) {
      const task = await request('/ScheduledTasks/' + scan.Id);
      if (task.State === 'Idle' && task.LastExecutionResult?.StartTimeUtc
          && task.LastExecutionResult.StartTimeUtc !== scan.LastExecutionResult?.StartTimeUtc) {
        assert.equal(task.LastExecutionResult.Status, 'Completed');
        completed = true;
        break;
      }
      await delay(500, undefined, { signal: t.signal });
    }
    assert.ok(completed, 'The designated server did not finish its new library scan');
    const { Items } = await request('/Items?Recursive=true&IncludeItemTypes=' + types[0] + '&Fields=Path,MediaStreams');
    const matches = Items.filter((item: { Path?: string }) => item.Path && path.relative(filename, item.Path) === '');
    t.diagnostic(JSON.stringify({ mode, matches: matches.length, scanned: Items.length, probeReads: reads('scan') }));
    assert.equal(matches.length, 1, 'The designated server must discover exactly one copy of the input');
    assert.ok(reads('scan'), 'Native probing must consume the verified input');
    const item = matches[0].Id;
    assert.ok(item);
    const codecs = music ? { Audio: 'wmav2' } : {
      Video: mode === 'video-transcode' ? 'mpeg2video' : 'h264', Audio: mode === 'audio-transcode' ? 'pcm_s16le' : 'aac',
    };
    for (const [type, codec] of Object.entries(codecs)) {
      const streams = matches[0].MediaStreams ?? [];
      assert.deepEqual(streams.filter((stream: { Type: string }) => stream.Type === type)
        .map((stream: { Codec: string }) => stream.Codec), [codec], 'Unexpected native ' + type + ' codec');
    }
    const Name = 'Web_' + randomUUID().slice(0, 8), Password = randomUUID();
    fixture.secrets.add(Password);
    const user = await request('/Users/New', 200, { Name, Password });
    await request('/Users/' + user.Id + '/Policy', 204, { ...user.Policy, IsAdministrator: true });
    const reference = await signInAt(origin, Name, Password, user.Id, true);
    assert.notEqual(reference.page.context(), page.context());
    report.phase = 'playback';
    const expected = await play(reference.page, origin, item);
    await expected.stop();
    await expected.verifyPlayback();
    assert.ok(reads('playback'), 'Native playback must consume the verified input again');
    assert.deepEqual(report.errors, []);
    t.diagnostic(JSON.stringify({ mode, playbackReads: reads('playback') }));
    assert.deepEqual(actual.protocol, expected.protocol);
    assert.equal(await digest(), original.sha256);
    const sockets = { postgres: verifyLoginSockets(page), designated: verifyLoginSockets(reference.page) };
    check({ mode, input: original, actual: actual.protocol, expected: expected.protocol, sockets });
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
      try { await proxy?.close(); } finally {
        try { await current.finish(); } finally { await rm(root, { force: true, recursive: true }); }
      }
    }
  }
}
