import { failureProperty } from '../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { itemLibraryOptions } from '../../src/library/options.js';
import { nativeGuid } from '../../src/users/native.js';
import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import { validationExecutable } from '../../tools/validation/paths.ts';
import { createTestRuntime } from '../helpers/runtime.ts';
import { fixturePackage } from '../plugins/fixture.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
export const requiredValidationServices = ['postgres'];
for (const foreign of [false, true])
  test(
    'HTTP subtitle upload and real ffprobe refresh on a private metadata mount, Windows source identity ' + foreign,
    async (t) => {
      const work = await mkdtemp(path.join(os.tmpdir(), 'review-sub-wire-')),
        program = path.join(work, 'program');
      const content = path.join(work, 'body'),
        sidecars = path.join(work, 'sidecars');
      await mkdir(content);
      await mkdir(sidecars);
      const identity = foreign ? 'Q:\\Fixture' : '/fixture-movies',
        moviePath = (foreign ? path.win32 : path.posix).join(identity, 'movie.mkv');
      const metadataIdentity = path.join(program, 'metadata'),
        definition = path.join(work, 'storage.json');
      await writeFile(
        path.join(content, 'movie.mkv'),
        await readFile(new URL('../playback/fixtures/vobsub-delivery/source.mkv', import.meta.url))
      );
      const storage = { instances: [] as Array<{ id: string; type: string; config: { root: string; writable: boolean; }; }>, mounts: [] as Array<{ path: string; instanceId: string; root: string; capabilities: { create: boolean; replace: boolean; mkdir: boolean; delete: boolean; } }>, prefixes: [] as Array<{ purpose?: string | undefined; identityRoot: string; accessRoot: string; style: string; returnAccess: string; }> };
      for (const [id, root, identityRoot, style, purpose] of [
        ['body', content, identity, foreign ? 'windows' : 'posix', 'media'],
        ['sidecars', sidecars, metadataIdentity, process.platform === 'win32' ? 'windows' : 'posix', 'metadata'],
      ] satisfies [unknown, unknown, unknown, unknown, unknown][]) {
        storage.instances.push({ id, type: 'local', config: { root, writable: true } });
        storage.mounts.push({
          path: '/' + id,
          instanceId: id,
          root: '/',
          capabilities: { create: true, replace: true, mkdir: true, delete: true },
        });
        storage.prefixes.push({
          identityRoot,
          accessRoot: '/' + id,
          style,
          returnAccess: 'Isolated ' + id,
          ...(purpose === 'metadata' ? { purpose } : {}),
        });
      }
      await writeFile(definition, JSON.stringify(storage));
      const db = await createPostgresTestDatabase(null, 'sub_wire');
      let runtime: Awaited<ReturnType<typeof createTestRuntime>>;
      t.after(async () => {
        try {
          await runtime?.close();
        } finally {
          try {
            await dropPostgresTestDatabase(db);
          } finally {
            await rm(work, { recursive: true, force: true });
          }
        }
      });
      await writeFile(path.join(content, '.ignore'), '*.review-nonmatch');
      const errors: Array<unknown[]> = [];
      runtime = await createTestRuntime({
        database: db,
        serverId: '682195b836dd48e78b8c2154aa232c11',
        programDataPath: program,
        storageConfiguration: definition,
        mediaEncoderOptions: { startupFFmpegPath: validationExecutable('ffmpeg') },
        configuration: { ...defaultConfiguration('server'), IsStartupWizardCompleted: true },
        onError: (error) => errors.push([failureProperty(error, 'code'), failureProperty(error, 'message')]),
      });
      await runtime.plugins.setEnabled('tmdb', false);
      const origin =
          'http://127.0.0.1:' + runtime.networkHost.listeners.find((x) => x.bound && x.scheme === 'http')!.port,
        token = (await runtime.apiKeys.create('Isolated subtitle wire')).AccessToken;
      const headers = { Authorization: 'MediaBrowser Token="' + token + '"', 'Content-Type': 'application/json' };
      const added = await fetch(
        origin + '/Library/VirtualFolders?name=Review&collectionType=movies&refreshLibrary=false',
        {
          method: 'POST',
          headers,
          signal: t.signal,
          body: JSON.stringify({
            LibraryOptions: {
              PathInfos: [{ Path: identity }],
              SaveSubtitlesWithMedia: false,
              SubtitleDownloadLanguages: ['eng', 'jpn'],
              RequirePerfectSubtitleMatch: true,
              MetadataSavers: [],
              TypeOptions: [{ Type: 'Movie', MetadataFetchers: [], ImageFetchers: [] }],
            },
          }),
        }
      );
      assert.equal(added.status, 204, await added.text());
      await runtime.libraryScanner!.runCompleteScan();
      const items = await fetch(origin + '/Items?Recursive=true&IncludeItemTypes=Movie&Fields=Path', {
        headers,
        signal: t.signal,
      });
      assert.equal(items.status, 200);
      const movies = (await items.json()).Items;
      const movie = movies.find((x: { Path: string }) => x.Path === moviePath)?.Id;
      assert.ok(movie, JSON.stringify({ movies: movies.map((x: { Type: unknown; Path: unknown }) => [x.Type, x.Path]), errors }));
      const key = (id: string) => id.replaceAll('-', '').toLowerCase();
      const options = await runtime.library.withItemRecord(movie, {}, (item) =>
        itemLibraryOptions(runtime.library, item)
      );
      t.diagnostic(JSON.stringify({ storedSaveWithMedia: options.SaveSubtitlesWithMedia }));
      assert.equal(options.SaveSubtitlesWithMedia, false);
      const get = async () => {
        const r = await fetch(origin + '/Items/' + movie + '/PlaybackInfo', { headers, signal: t.signal });
        assert.equal(r.status, 200);
        return (await r.json()).MediaSources[0].MediaStreams;
      };
      assert.ok((await get()).some((s: { Type: string }) => s.Type === 'Video'));
      const upload = await fetch(origin + '/Videos/' + movie + '/Subtitles', {
        method: 'POST',
        headers,
        signal: t.signal,
        body: JSON.stringify({
          Format: 'srt',
          Language: 'en',
          Data: Buffer.from('1\n00:00:00,000 --> 00:00:00,500\nExample\n').toString('base64'),
        }),
      });
      assert.equal(upload.status, 204, await upload.text());
      const filename = path.join(sidecars, 'library', key(movie).slice(0, 2), key(movie), 'movie.en.srt');
      assert.match(await readFile(filename, 'utf8'), /Example/);
      await runtime.metadata!.drain();
      await runtime.metadata!.refresh(movie, { MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'None' });
      const visible = (await get()).filter((s: { Type: string; IsExternal: boolean }) => s.Type === 'Subtitle' && s.IsExternal === true);
      const stored = (await db.rows('MediaStreamInfos', { where: { ItemId: nativeGuid(movie) } }))
        .filter((s) => s.IsExternal === true)
        .map((s) => [s.StreamIndex, s.Language, s.Path]);
      assert.equal(visible.length, 1);
      assert.equal(visible[0].Language, 'eng');
      const relative = path.relative(sidecars, filename);
      assert.equal(visible[0].Path, path.join(metadataIdentity, relative));
      assert.deepEqual(stored, [[visible[0].Index, 'eng', path.join('%MetadataPath%', relative)]]);
      const stream = await fetch(
        origin + '/Videos/' + movie + '/' + movie + '/Subtitles/' + visible[0].Index + '/Stream.srt',
        { headers, signal: t.signal }
      );
      assert.equal(stream.status, 200);
      assert.match(await stream.text(), /Example/);

      const source = await fixturePackage(work, { id: 'harbour-captions' });
      const receipt = path.join(work, 'searches.txt');
      await writeFile(receipt, '');
      await writeFile(path.join(source, 'index.js'), `import { appendFile } from 'node:fs/promises';
        export async function activate(context) {
          await context.register('subtitle', {
            name: 'Harbour Captions', supportedMediaTypes: ['Movie'],
            async search(request) {
              await appendFile(${JSON.stringify(receipt)}, request.Language + '\\n');
              return request.ContentType === 'Movie' && request.IsAutomated && request.IsPerfectMatch
                && request.TwoLetterISOLanguageName === 'ja' ? [{ id: 'evening', Format: 'srt' }] : [];
            },
            getSubtitles(id) {
              if (id !== 'evening') throw Error('Unknown subtitle');
              return { language: 'ja', format: 'srt', hearingImpaired: true,
                bytes: Buffer.from('1\\n00:00:00,000 --> 00:00:01,000\\nEvening ferry\\n') };
            }
          });
        }`);
      assert.equal((await runtime.plugins.install(source)).status, 'active');
      await runtime.probe!.refresh(movie, { force: true, metadataRefreshMode: 'ValidationOnly', signal: t.signal });
      assert.equal(await readFile(receipt, 'utf8'), '');
      if (foreign) await runtime.metadata!.refresh(movie, { MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'None' });
      else await runtime.probe!.refresh(movie, { force: true, metadataRefreshMode: 'Default', signal: t.signal });
      assert.equal(await readFile(receipt, 'utf8'), 'jpn\n', JSON.stringify(errors));
      const automatic = path.join(path.dirname(filename), 'movie.ja.sdh.srt');
      assert.match(await readFile(automatic, 'utf8'), /Evening ferry/);
      const after = await db.rows('MediaStreamInfos', { where: { ItemId: nativeGuid(movie) } });
      const japanese = after.find(row => row.StreamType === 2 && row.IsExternal && row.Language === 'jpn');
      assert.ok(japanese);
      assert.equal(japanese.IsHearingImpaired, true);
      assert.equal(japanese.Path, path.join('%MetadataPath%', path.relative(sidecars, automatic)));
      const downloaded = await fetch(origin + '/Videos/' + movie + '/' + movie + '/Subtitles/' + japanese.StreamIndex + '/Stream.srt',
        { headers, signal: t.signal });
      assert.equal(downloaded.status, 200);
      assert.match(await downloaded.text(), /Evening ferry/);
      await runtime.probe!.refresh(movie, { force: true, metadataRefreshMode: 'FullRefresh', signal: t.signal });
      assert.equal(await readFile(receipt, 'utf8'), 'jpn\n', 'Existing text tracks prevent a second search');
      assert.equal((await get()).filter((row: { Type: string; IsExternal: boolean }) => row.Type === 'Subtitle' && row.IsExternal).length, 2);
    }
  );
