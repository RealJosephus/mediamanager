import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pluginActivationPath } from '../../../src/plugins/repository.js';
import type { createWebServerFixture } from '../web-fixture.ts';

const id = 'program-cues', version = '1.0.0';
type Fixture = Awaited<ReturnType<typeof createWebServerFixture>>;

// Publish through a separately installed provider so the browser exercises
// the scanner's file identity, provider visibility and normal playback DTOs.
export async function publishSegments(server: Fixture, media: 'Movie' | 'Audio' | 'AudioBook') {
  const itemId = server.media?.item?.Id;
  assert.ok(itemId);
  const type = { Movie: 'Movies.Movie', Audio: 'Audio.Audio', AudioBook: 'AudioBook' }[media];
  const root = await mkdtemp(path.join(os.tmpdir(), 'program-cues-'));
  async function sourceFlag() {
    const response = await server.administratorRequest('/Items?Ids=' + itemId + '&Recursive=true&Fields=MediaSources');
    assert.equal(response.status, 200);
    const { Items } = await response.json();
    assert.equal(Items.length, 1);
    const [source] = Items[0].MediaSources;
    assert.equal(source.Id, itemId);
    return source.HasSegments;
  }
  async function read() {
    const response = await server.administratorRequest('/MediaSegments/' + itemId);
    assert.equal(response.status, 200);
    return response.json();
  }
  try {
    assert.equal(await sourceFlag(), false);
    await writeFile(path.join(root, 'package.json'), JSON.stringify({
      name: id, version, license: 'GPL-3.0-only', type: 'module',
      dependencies: { '@mediamanager/plugin-sdk': '0.1.0' },
      mediamanager: { id, name: 'Program cues', entry: 'index.js' },
    }));
    await writeFile(path.join(root, 'index.js'), [
      'import { randomUUID } from "node:crypto";',
      'export function activate(context) {',
      '  context.onReady(async ({ mediaSegments: api }) => {',
      '    const name = "Program cues";',
      '    await context.register("mediaSegment", { name });',
      '    const items = await api.listAnalyzableItems(["MediaBrowser.Controller.Entities.' + type + '"]);',
      '    const item = items.find(row => row.Id.replaceAll("-", "").toLowerCase() === ' + JSON.stringify(itemId) + ');',
      '    if (!item || !await api.providerEnabled(item.Id, name)) throw Error("Missing cue target");',
      '    const segments = [{ Id: randomUUID(), Type: 3, StartTicks: 1n, EndTicks: 10000n }];',
      ...(media === 'Movie' ? [
        '    segments.push({ Id: randomUUID(), Type: 5, StartTicks: 50000000n, EndTicks: 300000000n });',
      ] : []),
      '    await api.saveMissing(item, name, segments);',
      '  });',
      '}',
    ].join('\n'));
    assert.equal((await server.application.plugins.install(root)).status, 'active');
  } finally { await rm(root, { recursive: true, force: true }); }
  assert.equal(await sourceFlag(), true);
  const published = await read();
  const expected = media === 'Movie' ? ['Recap', 'Intro'] : ['Recap'];
  assert.equal(published.TotalRecordCount, expected.length);
  assert.deepEqual(published.Items.map((segment: { Type: string }) => segment.Type), expected);
  return async () => {
    // HasSegments reports persisted rows. The endpoint separately filters
    // disabled providers, as in Jellyfin's MediaSegmentManager.
    const set = async (enabled: boolean) => {
      const result = await server.administratorRequest(pluginActivationPath(id, version, enabled), { method: 'POST' });
      assert.equal(result.status, 204);
    };
    await set(false);
    assert.equal(await sourceFlag(), true);
    assert.deepEqual((await read()).Items, []);
    await set(true);
    assert.deepEqual(await read(), published);
  };
}
