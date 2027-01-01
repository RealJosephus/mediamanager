import { pluginActivationPath } from '../../src/plugins/repository.js';
import { requireFixture } from '../helpers/required-fixture.ts';
import type { ReadyWebProcess, WebProcessMessage } from '../helpers/web-production-process.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import type { RunningProductionInstance } from '../../src/main.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import { listeningPort } from '../helpers/listening-port.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { waitForLibraryScan } from '../helpers/wait-for-reviewed-scan.ts';
import { createServer } from 'node:http';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { transferDatabase } from '../../src/migration/database-transfer.js';
import { startProductionInstance } from '../../src/main.js';
import { SystemLifecycle } from '../../src/system/lifecycle.js';
import { nativeGuid } from '../../src/users/native.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { currentNativeSqliteInputs } from '../../tools/validation/current-native-sqlite-inputs.ts';
import { refreshLibraryTaskId } from '../../src/tasks/index.js';
import { decodeConfigurationXml } from '../../src/core/configuration-xml.js';
import { readXml, xmlNode } from '../../src/core/xml.js';
import { prepareEncoderMovie, prepareMovieMedia, type EncoderMovie } from './fixtures/movie-media.mts';
import { captionTypeface } from './fixtures/styled-captions.mts';
import { runMediaTool, type MediaToolRun } from '../helpers/media-tool.ts';
import { errorObservation } from '../helpers/error-observation.ts';
export { assertWebObservationsClean, jellyfinWebObservationPolicy } from './web-observations.ts';

const mimeTypes: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm' };

interface WebPreparation {
  mediaPreparation?: unknown; processes?: unknown[]; restarts?: unknown[];
  requests?: unknown[]; runtimeErrors?: unknown[]; cleanup?: unknown[];
}
interface WebMedia {
  name: string; libraryName: string; filename?: string; files: Partial<Record<string, { bytes: number; sha256: string }>>;
  font?: { bytes: number; sha256: string };
  preparation?: Awaited<ReturnType<typeof prepareMovieMedia>>;
  item?: { Id: string; Name: string; Path: string; ImageTags?: { Primary?: string }; MediaStreams?: Array<{ Type: string; Codec: string }>; RunTimeTicks?: string | number; [key: string]: unknown };
  scan?: unknown; storage?: unknown;
}
async function startWebProductionProcess({ environment, preparation, signal, onError }: {
  environment: NodeJS.ProcessEnv; preparation: WebPreparation; signal?: AbortSignal;
  onError: (error: unknown, timestamp: string) => void;
}) {
  signal?.throwIfAborted();
  const script = fileURLToPath(new URL('../helpers/web-production-process.ts', import.meta.url));
  const child = spawn(process.execPath, [script], { env: environment, windowsHide: true,
    serialization: 'advanced', stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const initialObservation = { pid: child.pid, parentPid: process.pid, stdout: '', stderr: '' };
  const observation: typeof initialObservation & {
    ready?: ReadyWebProcess;
    closed?: { listenersClosed: boolean };
    failure?: unknown;
    error?: unknown;
    exit?: { code: unknown; signal: unknown };
    closeRequestError?: unknown;
    cleanupError?: ReturnType<typeof errorObservation>;
  } = initialObservation;
  (preparation.processes ??= []).push(observation);
  child.stdout!.on('data', (bytes: string) => { observation.stdout += bytes; });
  child.stderr!.on('data', (bytes: string) => { observation.stderr += bytes; });
  const { promise: ready, resolve: readyResolve, reject: readyReject } = Promise.withResolvers<ReadyWebProcess>();
  let closing: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
  child.on('message', raw => {
    if (typeof raw !== 'object' || raw === null || !('type' in raw)) return;
    const message = raw as WebProcessMessage;
    if (message.type === 'ready') { observation.ready = message; readyResolve(message); }
    else if (message.type === 'closed') observation.closed = message;
    else if (message.type === 'runtime-error') onError(message.error, message.at);
    else if (message.type === 'failure') {
      observation.failure = message.error;
      const reason = failureProperty(message.error, 'message');
      readyReject(new Error(typeof reason === 'string' ? reason : 'The Web production process failed.', { cause: message.error }));
    }
  });
  child.once('error', (error: Error) => { observation.error = error.message; readyReject(error); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once('close', (code, exitSignal) => {
    observation.exit = { code, signal: exitSignal };
    readyReject(new Error('The Web production process exited before becoming ready: ' + observation.stderr));
    resolve({ code, signal: exitSignal });
  }));
  const close = () => closing ??= (async () => {
    signal?.removeEventListener('abort', abort);
    if (child.connected) child.send({ type: 'close' }, (error) => {
      if (error) observation.closeRequestError = failureProperty(error, 'message');
    });
    const result = await exited;
    assert.equal(result.code, 0, observation.stderr || String(failureProperty(observation.failure, 'message') ?? ''));
    assert.equal(result.signal, null);
    assert.equal(observation.closed?.listenersClosed, true);
    return result;
  })();
  const abort = () => {
    readyReject(requireFixture(signal, "signal").reason);
    void close().catch((error: unknown) => { observation.cleanupError = errorObservation(error); });
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const description = await ready;
    signal?.throwIfAborted();
    return { ...description, close };
  } catch (error) {
    try { await close(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Web process startup and cleanup failed.'); }
    throw error;
  }
}

/** Serve the verified, unmodified client files on a different origin. No API proxy. */
export async function serveWebClient(root: string) {
  const resources = new Map<string, { bytes: number; sha256: string }>(), errors: unknown[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      if (!['GET', 'HEAD'].includes(request.method!)) { response.writeHead(405).end(); return; }
      const pathname = decodeURIComponent(new URL(request.url!, 'http://client.invalid').pathname);
      const filename = path.resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
      const relative = path.relative(root, filename);
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        response.writeHead(403).end(); return;
      }
      let info: Awaited<ReturnType<typeof stat>>;
      try { info = await stat(filename); } catch (error) { if (failureProperty(error, 'code') === 'ENOENT') { response.writeHead(404).end(); return; } throw error; }
      if (!info.isFile()) { response.writeHead(404).end(); return; }
      const bytes = await readFile(filename);
      resources.set(relative.replaceAll('\\', '/'), { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
      response.writeHead(200, { 'Content-Type': mimeTypes[path.extname(filename)] ?? 'application/octet-stream',
        'Content-Length': bytes.length, 'Cache-Control': 'no-store' });
      response.end(request.method === 'HEAD' ? undefined : bytes);
    })().catch(error => { errors.push(error.message); if (!response.headersSent) response.writeHead(500); response.end(); });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { origin: `http://127.0.0.1:${listeningPort(server)}`, resources, errors,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }) };
}

export type WebLibrary = boolean | EncoderMovie | 'photos' | 'collections' | 'recommendations' | 'similarity' | 'series' | 'concert' | 'album' | 'lyrics' | 'books' | 'spoken' | 'wma'
  | 'captions' | 'search' | 'movie-filters' | 'track-preferences' | 'accessible-tracks' | 'styled-captions' | 'extras' | 'stack' | 'stack-editions' | 'chapters';

/** Import the current native database, then use the production entry and public APIs. */
export async function createWebServerFixture({ populated = false, audioFixture, resumePlayback = false, timeline = false,
  legacyAuthorization = true, webClientUrl, preparation = {}, signal, libraryUpdateDuration }: { populated?: WebLibrary; audioFixture?: URL; resumePlayback?: boolean; timeline?: boolean; legacyAuthorization?: boolean; webClientUrl?: string; preparation?: WebPreparation; signal?: AbortSignal; libraryUpdateDuration?: number } = {}) {
  signal?.throwIfAborted();
  const supplied = await currentNativeSqliteInputs();
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'mediamanager-web-')));
  const instanceDirectory = path.join(directory, 'instance');
  const secrets = new Set<string>();
  if (process.env.MEDIAMANAGER_TEST_POSTGRES) secrets.add(process.env.MEDIAMANAGER_TEST_POSTGRES);
  const errors: Array<string> = [];
  preparation.requests = [];
  preparation.runtimeErrors = [];
  preparation.cleanup = [];
  let lifecycle: SystemLifecycle<RunningProductionInstance> | undefined;
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, application: RunningProductionInstance , observerOpening: Promise<PostgresDatabase> | undefined, processOwner: Awaited<ReturnType<typeof startWebProductionProcess>>, closing: Promise<void> | undefined;
  const observeDatabase = () => {
    if (closing) throw new Error('The Web fixture is closing.');
    return observerOpening ??= PostgresDatabase.open({
      connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema: database.schemaName,
      deferRuntimeSchemaInitialization: true,
    });
  };
  const close = () => closing ??= (async () => {
    const failures = [];
    for (const [name, action] of [
      ['production-instance', async () => {
        await processOwner?.close();
        if (lifecycle) await lifecycle.close();
        else await application?.close();
        if (application) assert.ok(application.networkHost.listeners.every((entry) => !entry.server.listening));
      }],
      ['postgres-observer', () => observerOpening?.then(database => database.close(), () => {})],
      ['postgres-schema', () => dropPostgresTestDatabase(database)],
      ['private-instance-and-media', async () => {
        assert.equal(path.dirname(directory), await realpath(os.tmpdir()));
        assert.ok(path.basename(directory).startsWith('mediamanager-web-'));
        await rm(directory, { recursive: true, force: true });
      }]
    ] satisfies [unknown, unknown][]) {
      try { await action(); preparation.cleanup!.push({ name, closed: true }); }
      catch (error) { failures.push(error); preparation.cleanup!.push({ name, closed: false, error: failureProperty(error, 'message') }); }
    }
    if (failures.length) throw new AggregateError(failures, 'Web fixture cleanup failed.');
  })();
  try {
    const serverId = supplied.initialization.serverId;
    assert.match(serverId, /^[a-f0-9]{32}$/iu);
    await mkdir(path.join(instanceDirectory, 'config'), { recursive: true });
    await mkdir(path.join(instanceDirectory, 'data/data'), { recursive: true });
    const stack = populated === 'stack' || populated === 'stack-editions';
    const resumePolicy = resumePlayback || stack ? { MinResumePct: 1, MaxResumePct: 90, MinResumeDurationSeconds: 30 } : null;
    const resumeXml = Object.entries({ ...resumePolicy, ...libraryUpdateDuration !== undefined && { LibraryUpdateDuration: libraryUpdateDuration } })
      .map(([name, value]) => `<${name}>${value}</${name}>`).join('');
    await writeFile(path.join(instanceDirectory, 'config/system.xml'), `<ServerConfiguration><IsStartupWizardCompleted>true</IsStartupWizardCompleted><EnableLegacyAuthorization>${legacyAuthorization}</EnableLegacyAuthorization><UICulture>en-US</UICulture><ServerName>Web acceptance</ServerName>${resumeXml}</ServerConfiguration>`);
    await writeFile(path.join(instanceDirectory, 'config/network.xml'), '<NetworkConfiguration><InternalHttpPort>0</InternalHttpPort><LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses><AutoDiscovery>false</AutoDiscovery><EnablePublishedServerUriByRequest>true</EnablePublishedServerUriByRequest></NetworkConfiguration>');
    await writeFile(path.join(instanceDirectory, 'data/data/device.txt'), serverId);
    const mediaRoot = path.join(directory, 'media');
    const style = process.platform === 'win32' ? 'windows' : 'posix';
    let media: WebMedia | undefined, mountContract = supplied.receipt.mountContract;
    const concert = populated === 'concert' || populated === 'album';
    if (concert || populated === 'lyrics') {
      audioFixture = new URL('../playback/fixtures/flac-copy-current/assets/upstream/subset/60 - mono audio.flac', import.meta.url);
    }
    const music = Boolean(audioFixture) || populated === 'wma';
    if (music) {
      const tracks = populated === 'album' ? path.join(mediaRoot, 'Chamber Ensemble', 'Evening programme') : mediaRoot;
      await mkdir(tracks, { recursive: true });
      const name = audioFixture ? 'Universal Audio Fixture.flac' : 'Universal Audio Fixture.wma', filename = path.join(tracks, name);
      if (audioFixture) await copyFile(audioFixture, filename);
      else {
        const commands: MediaToolRun[] = [];
        preparation.mediaPreparation = { commands };
        await runMediaTool('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n', '-f', 'lavfi',
          '-i', 'sine=frequency=620:sample_rate=48000', '-t', '90', '-c:a', 'wmav2', '-ac', '2', '-b:a', '128k', filename], commands, signal);
      }
      if (populated === 'lyrics') await writeFile(path.join(tracks, 'Universal Audio Fixture.lrc'),
        '[00:01.25]Harbour <b>lights</b> & waves\n[00:04.50]Evening ferry\n');
      const bytes = await readFile(filename);
      media = { name, libraryName: 'Universal Audio', filename,
        files: { [name]: { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } } };
      if (concert && audioFixture) {
        const second = 'Evening Overture.flac';
        await copyFile(audioFixture, path.join(tracks, second));
        media.files[second] = media.files[name];
      }
    } else if (populated === 'spoken') {
      const name = 'Mountain roads', directory = path.join(mediaRoot, name), commands: MediaToolRun[] = [];
      await mkdir(directory, { recursive: true });
      preparation.mediaPreparation = { commands };
      media = { name, libraryName: 'Spoken Shelf', files: {} };
      for (const [index, title] of ['Timberline', 'Passage', 'Summit'].entries()) {
        const file = '0' + (index + 1) + ' - ' + title + '.flac', filename = path.join(directory, file);
        await runMediaTool('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n', '-f', 'lavfi',
          '-i', 'anullsrc=r=16000:cl=mono', '-t', '1200', '-c:a', 'flac',
          '-metadata', 'title=' + title, '-metadata', 'album=' + name, '-metadata', 'track=' + (index + 1),
          '-metadata', 'artist=Glacier', '-metadata', 'album_artist=Alpine Library', filename], commands, signal);
        if (index === 0) media.filename = filename;
        const bytes = await readFile(filename);
        media.files[file] = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      }
    } else if (populated === 'books') {
      const { PDFDocument, rgb } = await import('pdf-lib');
      const document = await PDFDocument.create();
      for (const color of [rgb(1, 0, 0), rgb(0, 1, 0), rgb(0, 0, 1)]) {
        const page = document.addPage([360, 480]);
        page.drawRectangle({ width: 360, height: 480, color });
      }
      const name = 'Coastal Atlas', file = name + '.pdf', filename = path.join(mediaRoot, file);
      await mkdir(mediaRoot);
      const bytes = await document.save();
      await writeFile(filename, bytes);
      media = { name, libraryName: 'Web Books', filename,
        files: { [file]: { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } } };
    } else if (populated === 'photos') {
      const name = 'Coastal walks', album = path.join(mediaRoot, name);
      await mkdir(album, { recursive: true });
      media = { name, libraryName: 'Web Photos', files: {} };
      for (const [source, file] of [['large.png', 'Aerial.png'], ['wide.png', 'Bay.png']] as const) {
        const bytes = await readFile(new URL('../images/fixtures/processor/' + source, import.meta.url));
        await writeFile(path.join(album, file), bytes);
        media.files[file] = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      }
    } else if (populated === 'series') {
      const name = 'Winter crossings', series = path.join(mediaRoot, name), season = path.join(series, 'Season 01');
      await mkdir(season, { recursive: true });
      await writeFile(path.join(series, 'tvshow.nfo'), '<tvshow><title>' + name + '</title><year>2025</year></tvshow>');
      await copyFile(new URL('../images/fixtures/processor/single.png', import.meta.url), path.join(series, 'poster.png'));
      // Prepare the canonical verified MP4 outside the scanned library, then
      // name each byte-identical copy according to its season and episode.
      const filename = path.join(directory, 'Web feature (2026).mp4');
      media = { name, libraryName: 'Web Shows', files: {},
        preparation: await prepareMovieMedia({ root: directory, filename, preparation, signal }) };
      const digest = createHash('sha256').update(await readFile(filename)).digest('hex');
      for (const [index, title] of ['Harbour', 'Open water', 'Landfall'].entries()) {
        const base = path.join(season, name + ' S01E0' + (index + 1));
        await copyFile(filename, base + '.mp4');
        await writeFile(base + '.nfo', '<episodedetails><title>' + title + '</title><season>1</season><episode>' +
          (index + 1) + '</episode><aired>2025-01-0' + (index + 1) + '</aired></episodedetails>');
        const data = await readFile(base + '.mp4');
        assert.equal(createHash('sha256').update(data).digest('hex'), digest);
        media.files[path.basename(base) + '.mp4'] = { bytes: data.length, sha256: digest };
      }
    } else if (populated) {
      const movieDirectory = path.join(mediaRoot, 'Web feature (2026)');
      await mkdir(movieDirectory, { recursive: true });
      const styled = populated === 'styled-captions';
      const chapters = populated === 'chapters';
      const original = path.join(styled || stack || chapters ? directory : movieDirectory, 'Web feature (2026).mp4');
      const stackName = populated === 'stack-editions' ? 'Web feature (2026) - Director' : 'Web feature (2026)';
      const encoder = populated === 'video-transcode' || populated === 'audio-transcode' || populated === 'remux';
      const filename = populated === 'remux' ? path.join(movieDirectory, 'Web feature (2026).flv')
        : styled || populated === 'audio-transcode' ? path.join(movieDirectory, 'Web feature (2026).mkv')
        : stack ? path.join(movieDirectory, stackName + ' cd1.mp4')
        : chapters ? path.join(movieDirectory, path.basename(original)) : original;
      const mediaPreparation = encoder ? await prepareEncoderMovie(populated, filename, preparation, signal)
        : await prepareMovieMedia({ root: directory, filename: original, preparation, signal,
          alternateAudio: populated === 'track-preferences' || populated === 'accessible-tracks' });
      let font: WebMedia['font'];
      if (chapters) {
        const metadata = path.join(directory, 'scenes.ffmeta');
        await writeFile(metadata, [';FFMETADATA1', ...['Harbour lights', 'Open water', 'Landfall'].flatMap((title, index) => [
          '[CHAPTER]', 'TIMEBASE=1/1000', 'START=' + index * 30000, 'END=' + (index + 1) * 30000, 'title=' + title,
        ]), ''].join('\n'));
        await runMediaTool('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n', '-i', original,
          '-f', 'ffmetadata', '-i', metadata, '-map', '0:v:0', '-map', '0:a:0', '-map_chapters', '1',
          '-c', 'copy', '-movflags', '+faststart', filename], mediaPreparation.commands, signal);
      }
      if (styled) {
        const { family, regular: input } = captionTypeface();
        const bytes = await readFile(input);
        font = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
        const subtitle = path.join(directory, 'film.ass');
        await writeFile(subtitle, [
          '[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 640', 'PlayResY: 360', '', '[V4+ Styles]',
          'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
          'Style: Default,' + family + ',32,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,1,0,2,10,10,20,1',
          '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
          'Dialogue: 0,0:00:00.00,0:01:25.00,Default,,0,0,0,,Harbour lights', '',
        ].join('\n'));
        await runMediaTool('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n', '-i', original, '-i', subtitle,
          '-map', '0:v:0', '-map', '0:a:0', '-map', '1:s:0', '-c', 'copy',
          '-disposition:s:0', 'default', '-metadata:s:s:0', 'language=eng', '-attach', input, '-metadata:s:t:0',
          'filename=Harbour.ttf', '-metadata:s:t:0', 'mimetype=application/x-truetype-font', filename], mediaPreparation.commands, signal);
      }
      const credits = populated === 'movie-filters'
        ? '<genre>Drama</genre><tag>Maritime</tag><mpaa>PG</mpaa><studio>North Pictures</studio>'
        : populated === 'search'
          ? '<mpaa>TV-Y7-FV</mpaa><actor><name>Web feature lead</name><role>Skipper</role></actor><studio>Web feature studio</studio>'
          : populated === 'recommendations'
            ? '<genre>Drama</genre><tag>Maritime</tag><director>Coral North</director><actor><name>Moss Vale</name><role>Steward</role></actor>' : '';
      await writeFile(path.join(movieDirectory, 'movie.nfo'), '<movie><title>Web feature</title><year>2026</year><plot>Controlled media for the unmodified Web client.</plot><runtime>2</runtime>' + credits + '</movie>');
      await copyFile(new URL('../images/fixtures/processor/single.png', import.meta.url), path.join(movieDirectory, 'poster.png'));
      const files: Partial<Record<string, { bytes: number; sha256: string; }>> = {};
      const entries = [path.basename(filename), 'movie.nfo', 'poster.png'];
      if (stack) {
        const second = stackName + ' cd2.mp4';
        await copyFile(original, path.join(movieDirectory, second));
        entries.push(second);
        // Let playback reach EOF without seeking or dispatching synthetic media events.
        const clip = (target: string, seconds: number) => runMediaTool('ffmpeg', [
          '-nostdin', '-hide_banner', '-loglevel', 'error', '-n', '-i', original, '-t', String(seconds),
          '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', '-movflags', '+faststart', target,
        ], mediaPreparation.commands, signal);
        await clip(filename, 8);
        if (populated === 'stack-editions') {
          // Both cuts and both continuations have distinguishable decoded durations.
          for (const [part, seconds] of [[1, 13], [2, 60]]) {
            const name = 'Web feature (2026) - Theatrical cd' + part + '.mp4';
            await clip(path.join(movieDirectory, name), seconds);
            entries.push(name);
          }
        }
      }
      if (populated === 'extras') {
        for (const name of ['Web feature (2026)-trailer.mp4', 'Recording the score-behindthescenes.mp4']) {
          await copyFile(filename, path.join(movieDirectory, name));
          entries.push(name);
        }
      }
      if (populated === 'captions' || populated === 'track-preferences' || populated === 'accessible-tracks') {
        const captions = ['spa', 'por'];
        if (populated === 'accessible-tracks') captions.push('por.sdh');
        for (const language of captions) {
          const name = 'Web feature (2026).' + language + '.srt';
          await writeFile(path.join(movieDirectory, name), '1\n00:00:00,000 --> 00:04:00,000\nReceiver captions ' + language + '\n\n');
          entries.push(name);
        }
      }
      for (const name of entries) {
        const bytes = await readFile(path.join(movieDirectory, name));
        files[name] = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      }
      media = { name: 'Web feature', libraryName: 'Web Movies', files, preparation: mediaPreparation,
        ...encoder && { filename }, ...font && { font } };
      if (populated === 'collections' || populated === 'recommendations' || populated === 'movie-filters' || populated === 'similarity') {
        const additional = [{ name: 'Second showing', year: 2024 }];
        if (populated === 'recommendations' || populated === 'movie-filters') additional.push({ name: 'Harbour lights', year: 2025 });
        for (const { name, year } of additional) {
          const base = `${name} (${year})`, folder = path.join(mediaRoot, base);
          await mkdir(folder);
          await copyFile(filename, path.join(folder, base + '.mp4'));
          await copyFile(path.join(movieDirectory, 'poster.png'), path.join(folder, 'poster.png'));
          const identity = populated === 'similarity' ? '<uniqueid type="imdb">tt0102024</uniqueid>' : '';
          const metadata = populated !== 'movie-filters' ? credits :
            (year === 2025 ? '<genre>Drama</genre><mpaa>PG</mpaa>' : '<genre>Comedy</genre><mpaa>G</mpaa>') +
            '<tag>Railway</tag><studio>Harbour Films</studio>';
          await writeFile(path.join(folder, 'movie.nfo'), `<movie><title>${name}</title><year>${year}</year><runtime>2</runtime>${metadata}${identity}</movie>`);
        }
      }
    }
    if (media) {
      mountContract = { mounts: [{ mountId: 'web-media', identityRoot: mediaRoot, accessRoot: '/web-media',
        pathStyle: style, caseSensitive: style !== 'windows', returnPolicy: 'required' }] };
      const filesystemRoot = path.parse(mediaRoot).root;
      await writeFile(path.join(directory, 'storage.json'), JSON.stringify({
        instances: [
          { id: 'web-media', type: 'local', config: { root: mediaRoot, createRoot: true, writable: true } },
          { id: 'web-ignore-ancestors', type: 'local', config: { root: filesystemRoot, writable: false } }
        ],
        mounts: [{ path: '/web-media', instanceId: 'web-media', root: '/', capabilities: {
          create: true, replace: true, mkdir: true, delete: true, rename: true, atomicReplace: true
        } }, { path: '/web-ignore', instanceId: 'web-ignore-ancestors', root: '/', capabilities: {} }],
        prefixes: [{ identityRoot: mediaRoot, accessRoot: '/web-media', style, caseSensitive: style !== 'windows',
          returnAccess: 'Controlled Web media remains available for native return.', purpose: 'library' }],
        // Observe actual ancestor .ignore files, including their real absence.
        // This read-only namespace is used only by the ignore reader; it is not
        // a media identity prefix or an assumption of empty host ancestors.
        ignorePrefixes: [{ identityRoot: filesystemRoot, accessRoot: '/web-ignore', style,
          caseSensitive: style !== 'windows', returnAccess: 'Actual read-only ignore ancestry.' }]
      }));
    }
    database = await createPostgresTestDatabase(null, 'web_client');
    const privateDatabase = path.join(directory, 'input.db');
    await copyFile(supplied.filename, privateDatabase);
    const source = new SqliteDatabase(privateDatabase, { readOnly: true, requireMigrationHistory: true });
    let administratorToken;
    try {
      const administrators = new Set(source.rows('Permissions', { where: { Kind: 0, Value: true } }).map((row) => (row.UserId! as string).toLowerCase()));
      administratorToken = source.rows('Devices').find((row) => row.AccessToken && administrators.has((row.UserId as string)?.toLowerCase()))?.AccessToken;
      assert.ok(administratorToken, 'The actual initialized native database must contain its authenticated administrator device.');
      secrets.add((administratorToken as string));
      await transferDatabase(source, database, { instanceBinding: { serverId, originIdentityDigest: supplied.receipt.input.sha256 },
        portableMountContract: mountContract });
    } finally { source.close(); }
    await database.close();
    const environment = { ...process.env,
      MEDIAMANAGER_INSTANCE: instanceDirectory, MEDIAMANAGER_POSTGRES: process.env.MEDIAMANAGER_TEST_POSTGRES,
      MEDIAMANAGER_POSTGRES_SCHEMA: database.schemaName,
      ...(webClientUrl ? { MEDIAMANAGER_WEB_CLIENT_URL: webClientUrl } : {}),
      ...(media ? { MEDIAMANAGER_STORAGE: path.join(directory, 'storage.json') } : {}) };
    const onRuntimeError = (error: unknown, context?: unknown) => {
      const message = failureProperty(error, 'message');
      errors.push(typeof message === 'string' ? message : String(error));
      const observed = errorObservation(error);
      const at = typeof context === 'string' ? context : new Date().toISOString();
      const phase = failureProperty(context, 'phase');
      const request = failureProperty(context, 'request');
      const url = failureProperty(request, 'url');
      preparation.runtimeErrors!.push({
        ...(observed && typeof observed === 'object' ? observed : { reason: observed }),
        at,
        ...(typeof phase === 'string' && { phase }),
        ...(typeof url === 'string' && { request: { method: failureProperty(request, 'method'), path: url.split('?', 1)[0] } }),
      });
    };
    const start = () => {
      signal?.throwIfAborted();
      return startProductionInstance({ environment, onError: onRuntimeError });
    };
    application = await start();
    const origin = `http://127.0.0.1:${application.networkHost.listeners.find((entry) => entry.scheme === 'http')!.port}`;
    const administratorRequest = async (pathname: string, { method = 'GET', body, client }: {
      method?: string; body?: unknown; client?: 'Emby Web' | 'Jellyfin Web';
    } = {}) => {
      const declaration = client ? `Client="${client}", ` : '';
      const response = await fetch(`${origin}${pathname}`, {
        method, headers: { Authorization: `MediaBrowser ${declaration}Token="${administratorToken}"`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      preparation.requests!.push({ pathname, method, status: response.status,
        ...(response.ok ? {} : { body: await response.clone().text() }) });
      return response;
    };
    const refreshLibrary = async () => {
      const completed = waitForLibraryScan(application.tasks, { signal: AbortSignal.timeout(90000) });
      assert.equal((await administratorRequest('/Library/Refresh', { method: 'POST' })).status, 204);
      const completion = await completed;
      assert.ok(completion, 'The fixture must observe the library scan before reading its result.');
      const [{ Result }] = completion;
      assert.equal(Result.Id, refreshLibraryTaskId);
      assert.equal(Result.Status, 'Completed', Result.ErrorMessage);
      await application.metadata!.drain();
      return Result;
    };
    if (media) {
      // The controlled NFO/image consumer has no external metadata dependency.
      assert.equal((await administratorRequest(pluginActivationPath('tmdb', application.plugins.get('tmdb').version, false), { method: 'POST' })).status, 204);
      const collectionType = music ? 'music' : populated === 'photos' ? 'homevideos' : populated === 'series' ? 'tvshows'
        : populated === 'books' || populated === 'spoken' ? 'books' : 'movies';
      assert.equal((await administratorRequest(`/Library/VirtualFolders?name=${encodeURIComponent(media.libraryName)}&collectionType=${collectionType}&refreshLibrary=false`, {
        method: 'POST', body: { LibraryOptions: { PathInfos: [{ Path: mediaRoot }], EnableRealtimeMonitor: false,
          ...timeline && { EnableTrickplayImageExtraction: true, ExtractTrickplayImagesDuringLibraryScan: false },
          ...populated === 'chapters' && { EnableChapterImageExtraction: true, ExtractChapterImagesDuringLibraryScan: true },
          EnableInternetProviders: false, PreferredMetadataLanguage: 'en-US' } }
      })).status, 204);
      const scan = await refreshLibrary();
      const discovered = await administratorRequest(music
        ? '/Items?IncludeItemTypes=Audio&Recursive=true&Fields=Path,MediaStreams'
        : populated === 'spoken' ? '/Items?IncludeItemTypes=AudioBook&Recursive=true&Fields=Path,MediaStreams,ParentId&SortBy=SortName'
        : populated === 'books' ? '/Items?IncludeItemTypes=Book&Recursive=true&Fields=Path'
        : populated === 'photos' ? '/Items?IncludeItemTypes=PhotoAlbum&Recursive=true&Fields=Path,ChildCount'
        : populated === 'series' ? '/Items?IncludeItemTypes=Series&Recursive=true&Fields=Path,ChildCount'
        : '/Items?IncludeItemTypes=Movie&Recursive=true&Fields=MediaSources,Overview,Path');
      assert.equal(discovered.status, 200);
      const items = (await discovered.json()).Items;
      const threeMovies = populated === 'recommendations' || populated === 'movie-filters';
      assert.equal(items.length, populated === 'spoken' || threeMovies ? 3 : populated === 'collections' || populated === 'similarity' || concert ? 2 : 1);
      media.item = populated === 'collections' || threeMovies || populated === 'similarity' ? items.find((item: { Name: string }) => item.Name === media!.name)
        : concert ? items.find((item: { Path: string }) => item.Path === media!.filename) : items[0];
      if (populated === 'spoken') {
        const tracks: NonNullable<WebMedia['item']>[] = items;
        media.item = tracks.find(row => row.Path === media!.filename);
        assert.ok(media.item?.ParentId);
        assert.ok(tracks.every(row => row.ParentId === media!.item!.ParentId && row.Type === 'AudioBook' &&
          row.MediaStreams?.some(stream => stream.Type === 'Audio' && stream.Codec === 'flac') &&
          Math.abs(Number(row.RunTimeTicks) / 10000000 - 1200) < 0.1));
      }
      else if (music) assert.equal(fixtureValue(media, "item", "Path"), media.filename);
      else if (populated === 'books') {
        assert.equal(media.item?.Path, media.filename);
        assert.equal(media.item?.Name, media.name);
        assert.equal(media.item?.MediaType, 'Book');
        assert.equal(media.item?.RunTimeTicks, 30000);
      }
      else if (populated === 'photos') {
        assert.equal(media.item?.Name, media.name);
        assert.equal(media.item?.ChildCount, 2);
      }
      else {
        assert.equal(fixtureValue(media, "item", "Name"), media.name);
        assert.ok(fixtureValue(media, "item", "ImageTags", "Primary"), 'The real scan must discover the controlled local image.');
      }
      media.scan = scan;
      const status = await administratorRequest('/Storage/Status');
      assert.equal(status.status, 200);
      media.storage = await status.json();
    }
    const username = `Web_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const password = randomUUID(); secrets.add(password);
    // Fixture preparation uses the real public API; the browser receives no token
    // or localStorage seed and must authenticate with the visible login form.
    const response = await fetch(`${origin}/Users/New`, { method: 'POST', headers: {
      Authorization: `MediaBrowser Token="${administratorToken}"`, 'Content-Type': 'application/json'
    }, body: JSON.stringify({ Name: username, Password: password }) });
    assert.equal(response.status, 200);
    const user = await response.json();
    assert.equal(user.Name, username);
    return { origin, get application() { return application; }, username, password, userId: user.Id, secrets, errors, close, media,
      administratorRequest, refreshLibrary,
      source: { sha256: supplied.receipt.input.sha256, serverId, mountContract, resumePolicy },
      async restart({ separateProcess = false, managed = false }: { separateProcess?: boolean; managed?: boolean } = {}) {
        assert.equal(processOwner, undefined, 'The fixture has already moved to its separate production process.');
        assert.ok(!lifecycle && !(managed && separateProcess), 'Only one lifecycle owner can control the instance.');
        const previous = application.networkHost.listeners;
        const port = previous.find((entry) => entry.scheme === 'http')!.port;
        await application.close();
        assert.ok(previous.every((entry) => !entry.server.listening));
        const filename = path.join(instanceDirectory, 'config/network.xml'), before = await readFile(filename);
        // Change only the selected XML field. Other known values retain their
        // original text, so setters such as BaseUrl do not run an extra time.
        const document = readXml(decodeConfigurationXml(before));
        const field = document.children.findLast(node => node.name === 'InternalHttpPort' && !node.namespaces.xmlns);
        if (field) { field.content = [String(port)]; field.text = String(port); field.children = []; }
        else document.content.push(readXml(`<InternalHttpPort>${port}</InternalHttpPort>`));
        const after = Buffer.from(xmlNode(document), 'utf8');
        await writeFile(filename, after);
        const initialRestart = { port, separateProcess,
          networkBefore: { bytes: before.length, sha256: createHash('sha256').update(before).digest('hex') },
          networkAfter: { bytes: after.length, sha256: createHash('sha256').update(after).digest('hex') },
          closedListeners: previous.map((entry) => ({ scheme: entry.scheme, address: entry.address,
            port: entry.port, listening: entry.server.listening })) };
        const restart: typeof initialRestart & { process?: { pid: unknown; parentPid: number; schema: unknown; serverId: unknown } } = initialRestart;
        (preparation.restarts ??= []).push(restart);
        if (separateProcess) {
          processOwner = await startWebProductionProcess({ environment, preparation, signal, onError: onRuntimeError });
          restart.process = { pid: processOwner.pid, parentPid: process.pid, schema: processOwner.schema, serverId: processOwner.serverId };
          assert.notEqual(processOwner.pid, process.pid);
          assert.equal(processOwner.schema, database.schemaName);
          assert.equal(processOwner.serverId, serverId);
        } else if (managed) {
          // Keep the address in the captured network configuration. The
          // restore endpoint owns all later restarts, just as in main.ts.
          const ready = Promise.withResolvers<void>();
          lifecycle = new SystemLifecycle<RunningProductionInstance>({
            start: ownership => startProductionInstance({ environment, onError: onRuntimeError, ...ownership }),
            onReady(next) { application = next; ready.resolve(); },
          });
          void lifecycle.run().catch(ready.reject);
          await ready.promise;
        } else application = await start();
        const listeners = processOwner?.listeners ?? application.networkHost.listeners;
        assert.equal(`http://127.0.0.1:${listeners.find(entry => entry.scheme === 'http')!.port}`, origin);
      },
      async savedUserData(itemId: unknown) {
        const observer = await observeDatabase();
        return observer.rows('UserData', {
          where: { UserId: nativeGuid(user.Id), ItemId: nativeGuid(itemId) }
        });
      },
      async savedPreference(key: string) {
        const observer = await observeDatabase();
        return observer.rows('CustomItemDisplayPreferences', {
          where: { UserId: nativeGuid(user.Id), Client: 'emby', Key: key }
        });
      } };
  } catch (error) {
    try { await close(); } catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Web fixture startup and cleanup failed.'); }
    throw error;
  }
}
