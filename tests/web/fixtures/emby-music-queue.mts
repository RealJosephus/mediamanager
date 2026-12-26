import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright';
import type { createWebServerFixture } from '../web-fixture.ts';

type Fixture = Awaited<ReturnType<typeof createWebServerFixture>>;
type Entry = { Id: string; PlaylistItemId: string };
type Session = {
  Id: string; NowPlayingItem?: { Id: string }; NowPlayingQueue?: Entry[];
  PlaylistIndex?: number; PlaylistLength?: number; PlaylistItemId?: string;
};

// The hosted player sends an index and a length on ordinary progress
// reports. The other signed-in session must be able to resolve the exact
// occurrence even though both the file and its library ID are identical.
export async function playEmbyCopies(page: Page, fixture: Fixture, tracks: Locator, song: string, duration: number, steps: string[]) {
  const completed = await page.evaluateHandle(() => {
    const entries: number[] = [];
    document.addEventListener('ended', event => {
      const audio = event.target;
      if (audio instanceof HTMLAudioElement && !audio.error && audio.currentSrc) entries.push(audio.currentTime);
    }, true);
    return entries;
  });
  const receipt = (event: string, index: number) => page.waitForResponse(response => {
    const url = new URL(response.url()), request = response.request();
    if (url.origin !== fixture.origin || request.method() !== 'POST' ||
        url.pathname.toLowerCase() !== '/emby/sessions/playing' + event) return false;
    const data = request.postDataJSON();
    return data.ItemId === song && (event ? data.PositionTicks >= duration * 0.9 : data.PlaylistIndex === index);
  });
  const [first] = await Promise.all([receipt('', 0), tracks.locator('.listItemBody:visible').first().click()]);
  let start = first;
  let queue: Entry[] | undefined, target: string | undefined;
  for (const index of [0, 1]) {
    assert.equal(start.status(), 204);
    const data = start.request().postDataJSON();
    assert.equal(data.PlaylistLength, 2);
    steps.push('audio-queue-start-' + index);
    const [stop, next] = await Promise.all([
      receipt('/stopped', index), index === 0 ? receipt('', 1) : undefined,
      (async () => {
        await page.waitForFunction(id => {
          const audio = document.querySelector<HTMLAudioElement>('audio.mediaPlayerAudio');
          return !!audio?.currentSrc && !audio.error && audio.readyState >= 2 && !audio.paused && audio.currentTime > 0.15
            && new URL(audio.currentSrc).pathname.toLowerCase() === '/emby/audio/' + id.toLowerCase() + '/universal';
        }, song);
        const sessions = await fixture.administratorRequest('/emby/Sessions', { client: 'Emby Web' });
        assert.equal(sessions.status, 200);
        const rows: Session[] = await sessions.json();
        const player = rows.find(row => row.NowPlayingItem?.Id === song);
        assert.ok(player);
        target ??= player.Id;
        assert.equal(player.Id, target);
        assert.equal(player.PlaylistLength, 2);
        assert.equal(player.PlaylistIndex, index);
        const response = await fixture.administratorRequest('/emby/Sessions/PlayQueue?Id=' + encodeURIComponent(target), { client: 'Emby Web' });
        assert.equal(response.status, 200);
        const { Items, TotalRecordCount }: { Items: Entry[]; TotalRecordCount: number } = await response.json();
        assert.equal(TotalRecordCount, 2);
        const entries = Items.map(({ Id, PlaylistItemId }) => ({ Id, PlaylistItemId }));
        assert.deepEqual(entries.map(row => row.Id), [song, song]);
        assert.ok(entries.every(row => row.PlaylistItemId));
        assert.notEqual(entries[0].PlaylistItemId, entries[1].PlaylistItemId);
        queue ??= entries;
        assert.deepEqual(entries, queue);
        assert.equal(player.PlaylistItemId, entries[index].PlaylistItemId);
        steps.push('audio-queue-reviewed-' + index);
      })(),
    ]);
    assert.equal(stop.status(), 204);
    assert.equal(stop.request().postDataJSON().PlaySessionId, data.PlaySessionId);
    if (next) start = next;
  }
  const times = await completed.jsonValue();
  assert.equal(times.length, 2);
  assert.ok(times.every(time => Math.abs(time - duration / 1e7) < 0.1));
  const saved = await fixture.savedUserData(song) as Array<{ PlayCount: number; Played: boolean }>;
  assert.ok(saved.length && saved.every(row => row.PlayCount === 3 && row.Played));
  steps.push('both-playlist-copies-decoded-and-counted');
}
