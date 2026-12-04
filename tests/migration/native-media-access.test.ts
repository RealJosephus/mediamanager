import { testDouble } from '../helpers/test-double.ts';

import { failureProperty } from '../../src/core/operation-failure.js';
import type { NativeTextCell } from '../../src/database/native-text.js';
import type { StorageDirectoryEntry } from '../../src/storage/index.js';
import type { BinaryLike } from 'node:crypto';
import type { Client } from 'pg';
import { assertValidationOutputChild, validationExecutable, validationOutputRoot } from '../../tools/validation/paths.ts';
import test, { after, before } from 'node:test';
import { acquireTestResource } from '../helpers/test-resource-lease.ts';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile, rm, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { tableDefinition } from '../../src/database/model.js';
import { transferDatabase, databaseDigest } from '../../src/migration/database-transfer.js';
import { createStatePackage, restoreRemoteStatePackage, restoreStatePackage } from '../../src/migration/state-package.js';
import { discoverInstanceState } from '../../src/migration/instance-state.js';
import { assertIsolatedInstanceOutput, cloneStoppedInstance } from '../../src/migration/instance-copy.js';
import { createIsolatedOfflineCopyCaptureSession, createStoppedServiceCaptureSession } from '../../src/migration/capture-session.js';
import { verifyNativeMediaAccess } from '../../src/migration/media-access.js';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { AListAdapter } from '../../plugins/alist/adapter.js';
import { WebDavAdapter } from '../../plugins/webdav/adapter.js';
import { createTestRuntime } from '../helpers/runtime.ts';
import { inspectInstanceConfiguration } from '../../src/configuration.js';
import { defaultLibraryOptions, type LibraryOptions } from '../../src/library/options.js';
import { nonemptyId } from '../../src/library/records.js';
import { getNewItemId } from '../../src/core/identity.js';
import { nativeGuid } from '../../src/users/native.js';
import { startActualAList } from '../storage/helpers/actual-alist.ts';
import { startActualWebDav } from '../storage/helpers/actual-webdav.ts';
import { knownAncestorIgnoreIdentityMap } from '../library/ignore-namespace-fixture.ts';
import { prepareFrozenVideo } from '../helpers/frozen-av.ts';
import { stopNativeReference } from '../../tools/compat/native-shutdown.ts';
import { resolveNativeTools, verifyNativeProcessInputs } from '../../tools/compat/native-process-inputs.ts';
import { prepareNativeApplicationData } from '../../tools/validation/native-application-data.ts';
import { samiMediaFilename, samiFallbackMediaFilename, samiMediaBytes, observeSamiMediaConsumer,
  observeSamiFallbackMediaConsumer, assertSameSamiMediaConsumer, assertRestoredSamiCache } from './helpers/sami-media-consumer.ts';

const id = '22222222-2222-2222-2222-222222222222';
const negativeId = '92929292-9292-9292-9292-929292929292';
const enabled = process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE && process.env.MEDIAMANAGER_JELLYFIN_DLL && process.env.MEDIAMANAGER_DOTNET
  && process.env.MEDIAMANAGER_TEST_POSTGRES && process.env.MEDIAMANAGER_ALIST_EXECUTABLE && process.env.MEDIAMANAGER_WEBDAV_EXECUTABLE;
let resourceLease: Awaited<ReturnType<typeof acquireTestResource>>;
before(async ({ signal }) => {
  if (enabled) resourceLease = await acquireTestResource('native-media-5244', { signal });
});
const sha = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const json = (value: unknown) => JSON.stringify(value, (_, entry) => typeof entry === 'bigint' ? entry.toString() : entry, 2);
const errorValue = (value: unknown, seen = new WeakSet()): unknown => {
  const fields = value as Record<string, unknown>;
  if (value == null || typeof value !== 'object') return value;
  if (seen.has(value)) return { circular: true };
  seen.add(value);
  try {
    return Array.isArray(value) ? value.map(entry => errorValue(entry, seen))
      : Object.fromEntries([...(value instanceof Error ? [['name', fields.name]] : []),
        ...Object.getOwnPropertyNames(value).map(key => [key, errorValue(fields[key], seen)] as const)]);
  } finally { seen.delete(value); }
};
const expected = (bytes: Buffer, range = false) => ({ bytes: String(bytes.length), sha256: sha(bytes), ...(range ? { range: { start: '17', end: '63', sha256: sha(bytes.subarray(17, 64)) } } : {}) });
const hostPathStyle = process.platform === 'win32' ? 'windows' : 'posix';

// Only these reports may leave the private exchange root. Never copy an
// instance, database, network configuration or state package into CI artifacts.
const branchReports = ['branch-result.json', 'owned-maintenance.json', 'capture-source-generation.json', 'capture-source-generation-failure.json',
  'sami-media-consumers.json', 'sami-fallback-media-consumers.json',
  'initial-nfo-restore.json', 'native-item.json', 'native-signed-access.json',
  'native-nfo-item.json', 'native-media-access.json', 'native-changed-nfo-item.json', 'reverse-nfo-restore.json',
  'reverse-native-nfo-item.json', 'reverse-native-media-access.json', 'reverse-node-reimport.json',
  'owned-native-trailer.json', 'owned-native-trailer-access.json', 'reverse-owned-native-trailer.json', 'reverse-owned-native-trailer-access.json',
  ...['native-process', 'native-changed-process', 'reverse-native-process'].flatMap(name => [`${name}.json`, `${name}.log`])];
async function preserveReports(directory: string, output: string, secrets: Set<string | undefined>) {
  const filenames = ['report.json', 'isolated-alist-access.json',
    ...['alist-process', 'webdav-process'].flatMap(name => [`${name}/actual-service.log`, `${name}/actual-instance.json`]),
    ...['webdav', 'alist'].flatMap(protocol => branchReports.map(name => `${protocol}/${name}`))];
  for (const relative of filenames) {
    let text: Awaited<ReturnType<typeof readFile>> | string;
    try { text = await readFile(path.join(directory, relative), 'utf8'); }
    catch (error) { if (failureProperty(error, 'code') === 'ENOENT') continue; throw error; }
    for (const secret of secrets) if (secret) text = text.replaceAll(secret, '[isolated credential redacted]');
    text = text.replace(/([?&](?:api_key|token|sign)=)[^&\s"']+/giu, '$1[redacted]');
    const target = path.join(output, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text, { flag: 'wx' });
  }
}

async function refreshNative(baseUrl: string, token: string | number | bigint | true | NativeTextCell | NodeJS.NonSharedUint8Array | Buffer<ArrayBufferLike>, itemId: string) {
  const response = await fetch(`${baseUrl}/Items/${itemId}/Refresh?metadataRefreshMode=FullRefresh&imageRefreshMode=None&replaceAllMetadata=false`, {
    method: 'POST', headers: { Authorization: `MediaBrowser Token="${token}"` }, signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 204, await response.text());
  return response.status;
}

async function waitNativeItem(baseUrl: string, token: string | number | bigint | true | NativeTextCell | NodeJS.NonSharedUint8Array | Buffer<ArrayBufferLike>, itemId: string, predicate: (arg0: { Overview: string; ProviderIds: { Tmdb?: string; }; }) => unknown) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const response = await fetch(`${baseUrl}/Items?Ids=${itemId}&Fields=Path,Overview,ProviderIds&Recursive=true`, {
      headers: { Authorization: `MediaBrowser Token="${token}"` }, signal: AbortSignal.timeout(2000),
    });
    if (response.status !== 200) assert.fail(`Native item query returned ${response.status}: ${await response.text()}`);
    const item = (await response.json()).Items?.[0];
    if (item && predicate(item)) return item;
    await delay(100);
  }
  throw new Error('Timed out waiting for native Jellyfin metadata refresh');
}

async function startNative(root: string, port: number, token: string | number | bigint | true | NativeTextCell | NodeJS.NonSharedUint8Array | Buffer<ArrayBufferLike>, { evidenceDirectory, evidenceName = 'native-process' }: { evidenceDirectory?: string; evidenceName?: string } = {}) {
  root = path.resolve(root);
  if (typeof evidenceDirectory !== 'string' || !evidenceDirectory) throw new TypeError('A native evidence directory outside the instance is required');
  evidenceDirectory = path.resolve(evidenceDirectory);
  const evidenceRelative = path.relative(root, evidenceDirectory);
  if (evidenceRelative === '' || (!path.isAbsolute(evidenceRelative) && evidenceRelative !== '..' && !evidenceRelative.startsWith(`..${path.sep}`))) {
    throw new Error('Native process evidence must be written outside the instance root');
  }
  if (!/^[A-Za-z0-9_-]+$/u.test(evidenceName)) throw new TypeError('Invalid native process evidence name');
  const dll = path.resolve(process.env.MEDIAMANAGER_JELLYFIN_DLL!);
  const { dotnet, ffmpeg, executables } = await resolveNativeTools();
  const { runtimeEnvironment, subtitleEditDataDirectory } = await prepareNativeApplicationData(root);
  const args = [dll, '--nowebclient', '--datadir', path.join(root, 'data'), '--configdir', path.join(root, 'config'), '--cachedir', path.join(root, 'cache'), '--logdir', path.join(root, 'log'), '--ffmpeg', ffmpeg];
  const childEnvironment = { ...process.env, ...runtimeEnvironment, MEDIAMANAGER_DOTNET: dotnet };
  const child = spawn(validationExecutable('dotnet', childEnvironment), args, { cwd: root, env: childEnvironment,
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const output: Uint8Array<ArrayBufferLike>[] = []; child.stdout.on('data', chunk => output.push(chunk)); child.stderr.on('data', chunk => output.push(chunk));
  let error; child.on('error', failure => error = failure);
  const baseUrl = `http://127.0.0.1:${port}`;
  let stopped: Promise<Readonly<Awaited<ReturnType<typeof import('../../tools/compat/native-shutdown.ts').stopNativeReference>>>>, receipt: Readonly<{ pid: number | undefined; shutdownStatus: number | null; forced: boolean; exitCode: number | null; signalCode: NodeJS.Signals | null; stopped: boolean; }>, inputFailure: unknown;
  const stop = () => stopped ??= stopNativeReference(child, async () => {
    const response = await fetch(baseUrl + '/System/Shutdown', { method: 'POST', headers: { Authorization: `MediaBrowser Token="${token}"` }, signal: AbortSignal.timeout(3000) });
    await response.body?.cancel();
    return response.status;
  }, async outcome => {
    let inputVerification;
    try {
      await verifyNativeProcessInputs({ executables, subtitleEditDataDirectory });
      inputVerification = { unchanged: true };
    } catch (failure) {
      inputFailure = failure;
      inputVerification = { unchanged: false, failure: String(failure) };
    }
    await writeFile(path.join(evidenceDirectory, `${evidenceName}.log`), Buffer.concat(output).toString().replaceAll((token as string | RegExp), '[isolated token redacted]'));
    await writeFile(path.join(evidenceDirectory, `${evidenceName}.json`), json({ executable: dotnet, args, port,
      executables, runtimeEnvironment, subtitleEditDataDirectory, inputVerification, ...outcome }));
  }).then(outcome => {
    // Preserve shutdown failure as the primary error; input checks are recorded
    // in either case but fail a clean shutdown only after its receipt is saved.
    if (inputFailure) throw inputFailure;
    return receipt = Object.freeze(structuredClone(outcome));
  });
  const assertStopped = async () => {
    if (!stopped) throw new Error('Native Jellyfin has not completed its owned shutdown');
    await stopped;
    if (child.exitCode !== receipt.exitCode || child.signalCode !== receipt.signalCode
      || receipt.exitCode !== 0 || receipt.signalCode !== null || receipt.stopped !== true) {
      throw new Error('Native Jellyfin no longer matches its clean shutdown receipt');
    }
    return structuredClone(receipt);
  };
  try {
    for (let attempt = 0; attempt < 600; attempt++) {
      if (error) throw error;
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`Isolated Jellyfin exited before readiness: ${child.exitCode ?? child.signalCode}`);
      }
      try {
        const ready = await fetch(baseUrl + '/System/Info', { headers: { Authorization: `MediaBrowser Token="${token}"` }, signal: AbortSignal.timeout(500) });
        await ready.body?.cancel();
        if (ready.ok && Buffer.concat(output).includes(Buffer.from('Main: Startup complete'))) return { baseUrl, stop, assertStopped, instanceRoot: root };
      } catch {}
      await delay(100);
    }
    throw new Error('Isolated Jellyfin did not become ready');
  } catch (failure) { await stop(); throw failure; }
}

test('PostgreSQL runtime over WebDAV and AList returns SQLite exchange state to actual Jellyfin with media, text subtitles and versioned NFO roundtrip', { skip: !enabled }, async t => {
  const sourceRoot = path.resolve(process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE!);
  const sourceInstanceState = await discoverInstanceState({ instanceRoot: sourceRoot });
  const evidence = assertValidationOutputChild(path.join(validationOutputRoot(), `native-media-access-${randomUUID()}`));
  const secrets = new Set([process.env.MEDIAMANAGER_TEST_POSTGRES].filter(value => value !== undefined));
  const requestedDirectory = path.join(os.tmpdir(), `mediamanager-media-return-${randomUUID()}`);
  const directory = await assertIsolatedInstanceOutput({ instanceState: sourceInstanceState, output: requestedDirectory });
  await mkdir(directory, { recursive: false });
  let actual: Awaited<ReturnType<typeof startActualAList>>, actualWebDav: Awaited<ReturnType<typeof startActualWebDav>>;
  t.after(async () => {
    const errors = [];
    try { await actualWebDav?.stop(); } catch (error) { errors.push(error); }
    try { await actual?.stop(); } catch (error) { errors.push(error); }
    try { await preserveReports(directory, evidence, secrets); } catch (error) { errors.push(error); }
    try { assert.equal(path.dirname(directory), os.tmpdir()); await rm(directory, { recursive: true }); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Actual storage services did not all clean up');
  });
  // Hold our own immutable stopped control for both long protocol branches.
  // Other tests can legitimately open the shared readonly SQLite input and
  // change temporary journal/directory generations without changing its bytes.
  // Keep cloneStoppedInstance's freshness checks, not a refreshed shared seal.
  const stoppedControl = path.join(directory, 'stopped-control');
  await cloneStoppedInstance({ instanceState: sourceInstanceState, destination: stoppedControl });
  const stoppedControlState = await discoverInstanceState({ instanceRoot: stoppedControl });
  actual = await startActualAList({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, port: 5244, evidenceDirectory: path.join(directory, 'alist-process') });
  secrets.add(actual.token);
  const readable = path.join(actual.media, 'returned-media');
  const missing = path.join(actual.root, 'missing-enumeration');
  const candidateMedia = path.join(actual.media, 'candidate-media');
  await mkdir(readable); await mkdir(candidateMedia);
  actualWebDav = await startActualWebDav({ sourceRoot: actual.media, basePath: '/return-webdav',
    evidenceDirectory: path.join(directory, 'webdav-process') });
  secrets.add(actualWebDav.authorization);
  // LocalMediaProxy.GetProxyUrl adds '/' only for paths without a leading '/'.
  const proxyPath = readable.replaceAll('\\', '/');
  const returnedAListRoot = proxyPath.startsWith('/') ? proxyPath : '/' + proxyPath;
  for (const [mount, root] of [['/Candidate', candidateMedia], [returnedAListRoot, readable]] satisfies [unknown, unknown][]) {
    await actual.api('admin/storage/create', { mount_path: mount, driver: 'Local', cache_expiration: 0, enable_sign: false, addition: JSON.stringify({ root_folder_path: root, show_hidden: true, thumbnail: false, mkdir_perm: '777' }) });
  }
  const preparedMedia = await prepareFrozenVideo(candidateMedia, { name: 'feature',
    metadata: { title: 'Current candidate embedded title' }, signal: t.signal });
  const media = preparedMedia.bytes, mediaRunTimeTicks = preparedMedia.runTimeTicks;
  await writeFile(path.join(candidateMedia, 'feature-trailer.mkv'), media);
  const assSubtitle = Buffer.from('[Script Info]\nScriptType: v4.00+\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.00,0:00:00.10,Default,,0,0,0,,Current candidate ASS 中文\n');
  const srtSubtitle = Buffer.from('1\n00:00:00,000 --> 00:00:00,100\nCurrent candidate subtitle 中文\n');
  const ssaSubtitle = Buffer.from('[Script Info]\nScriptType: v4.00\n[V4 Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, TertiaryColour, BackColour, Bold, Italic, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, AlphaLevel, Encoding\nStyle: Default,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,1,2,0,2,10,10,10,0,1\n[Events]\nFormat: Marked, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: Marked=0,0:00:00.00,0:00:00.10,Default,,0,0,0,,Current candidate SSA 中文\n');
  const vttSubtitle = Buffer.from('WEBVTT\n\n00:00:00.000 --> 00:00:00.100\nCurrent candidate WebVTT 中文\n');
  const samiSubtitle = samiMediaBytes(false), nativeChangedSami = samiMediaBytes(true);
  const candidateNfo = Buffer.from('<?xml version="1.0" encoding="utf-8"?>\r\n<movie>\r\n  <title>Candidate NFO title 中文</title>\r\n  <plot>Candidate NFO overview &amp; exact bytes.</plot>\r\n  <uniqueid type="tmdb" default="true">919191</uniqueid>\r\n</movie>\r\n');
  const nativeChangedNfo = Buffer.from('<?xml version="1.0" encoding="utf-8"?>\n<movie>\n  <title>Native changed NFO title 中文</title>\n  <plot>Native changed overview &amp; reverse migration.</plot>\n  <uniqueid type="tmdb" default="true">929292</uniqueid>\n</movie>\n');
  await writeFile(path.join(candidateMedia, 'feature.de.ass'), assSubtitle);
  await writeFile(path.join(candidateMedia, 'feature.en.forced.srt'), srtSubtitle);
  await writeFile(path.join(candidateMedia, 'feature.ja.ssa'), ssaSubtitle);
  await writeFile(path.join(candidateMedia, 'feature.fr.vtt'), vttSubtitle);
  await writeFile(path.join(candidateMedia, samiMediaFilename), samiSubtitle);
  await writeFile(path.join(candidateMedia, samiFallbackMediaFilename), samiSubtitle);
  const reports: Array<{ runtimeDatabase: string; storageProtocol: string; databaseDigestEqual: boolean; candidateRefreshHttpStatus: number; name: string; runtimeTicks: bigint; subtitleFormatsVerified: Array<undefined | string>; positiveVerified: boolean; nativeCurrentItemFieldsVerified: boolean; nativeNfoRefreshStatus: number; nativeNfoFieldsVerified: boolean; nativeNfoBytesVerified: boolean; nativeNfoTitleValue: unknown; embeddedTitleRetained: boolean; nativeChangedRefreshStatus: number; nativeChangedNfoFieldsVerified: boolean; reverseRemoteRestoreVerified: boolean; reverseNativeRefreshStatus: number; reverseNativeFieldsVerified: boolean; reverseNativeAccessVerified: boolean; reverseNodeImportVerified: boolean; reverseNodeNfoRefreshStatus: number; reverseNodeNfoBytesVerified: boolean; negativeDirectoryVerified: boolean; negativeHttpReadVerified: boolean; completeLibraryVerified: boolean }> = [];
  for (const [index, storageProtocol] of ['webdav', 'alist'].entries()) await t.test(storageProtocol, async () => {
    const phase = (name: string) => process.stderr.write('[native-media-phase] ' + JSON.stringify({
      storageProtocol, phase: name, pid: process.pid, at: new Date().toISOString() }) + '\n');
    phase('branch-start');
    await rm(path.join(candidateMedia, 'movie.nfo'), { force: true });
    await rm(path.join(readable, 'movie.nfo'), { force: true });
    const root = path.join(directory, storageProtocol); await mkdir(root);
    const working = path.join(root, 'current');
    await cloneStoppedInstance({ instanceState: stoppedControlState, destination: working });
    const sqlitePath = path.join(working, 'data/data/jellyfin.db');
    let sqlite: SqliteDatabase | null = new SqliteDatabase(sqlitePath, { requireMigrationHistory: true });
    t.after(() => {
      const ownedSqlite = sqlite; sqlite = null;
      try { ownedSqlite?.close(); } catch { /* Branch cleanup already reported failures for an owned connection. */ }
    });
    const movie = sqlite.rows('BaseItems', { where: { Id: id } })[0]; assert.ok(movie);
    // A physical media folder and a UserRoot CollectionFolder are distinct
    // native entities. Their persisted path membership selects library options.
    const programDataPath = path.join(working, 'data');
    const nativeSettings = await inspectInstanceConfiguration(working);
    const enableCaseSensitiveItemIds = nativeSettings.configuration.EnableCaseSensitiveItemIds;
    const identityOptions = { programDataPath, enableCaseSensitiveItemIds: enableCaseSensitiveItemIds as undefined | boolean };
    const trailerPath = path.join(readable, 'feature-trailer.mkv');
    const trailerId = nativeGuid(getNewItemId(trailerPath, 'MediaBrowser.Controller.Entities.Trailer', identityOptions));
    const nodeConfiguration = { UICulture: 'en-US', IsStartupWizardCompleted: true, DummyChapterDuration: 0, EnableCaseSensitiveItemIds: (enableCaseSensitiveItemIds as undefined | boolean) };
    const initialOwnedMaintenance = { itemId: trailerId, identityPath: trailerPath, mediaSha256: sha(media),
      input: { inspectedIdentityFlag: { present: Object.hasOwn(nativeSettings.configuration, 'EnableCaseSensitiveItemIds'), value: enableCaseSensitiveItemIds ?? null },
        nodeConfiguration, ownerPath: path.join(readable, 'feature.mkv'), programDataPath } as { inspectedIdentityFlag: { present: boolean; value: {} | null; }; nodeConfiguration: { UICulture: string; IsStartupWizardCompleted: boolean; DummyChapterDuration: number; EnableCaseSensitiveItemIds: unknown; }; ownerPath: string; programDataPath: string } & { libraryOptions?: unknown; nodeDirectory?: unknown; owner?: import('../../src/database/postgres-item-query-contracts.js').NativeItemRow }, initial: {} as {
          before?: import('../../src/database/postgres-item-query-contracts.js').NativeItemRow[];
          transport?: ReturnType<typeof describeTransportTime>;
          beforeHttp?: Awaited<ReturnType<typeof readOwnedTrailer>>;
          after?: import('../../src/database/postgres-item-query-contracts.js').NativeItemRow;
          afterHttp?: Awaited<ReturnType<typeof readOwnedTrailer>>;
        }, reimport: {} as {
          transport?: ReturnType<typeof describeTransportTime>;
          imported?: import('../../src/database/postgres-item-query-contracts.js').NativeItemRow;
          before?: import('../../src/database/postgres-item-query-contracts.js').NativeItemRow;
          configuration?: { EnableCaseSensitiveItemIds: unknown; UICulture: string; IsStartupWizardCompleted: boolean; DummyChapterDuration: number; };
          directory?: unknown;
          beforeHttp?: Awaited<ReturnType<typeof readOwnedTrailer>>;
          after?: import('../../src/database/postgres-item-query-contracts.js').NativeItemRow;
          afterHttp?: Awaited<ReturnType<typeof readOwnedTrailer>>;
        } };
    const ownedMaintenance: typeof initialOwnedMaintenance & {
      nativeBefore?: Awaited<ReturnType<typeof observeNativeInputs>>;
      nativeAfter?: Awaited<ReturnType<typeof observeNativeInputs>>;
      nativeStored?: { OwnerId: unknown; ExtraType: unknown; Path: unknown; ParentId: unknown; RunTimeTicks: string | number | bigint | boolean; };
      reverseNativeBefore?: Awaited<ReturnType<typeof observeNativeInputs>>;
      reverseNativeAfter?: Awaited<ReturnType<typeof observeNativeInputs>>;
    } = initialOwnedMaintenance;
    const samiConsumers = { scope: 'Normally discovered .smi SAMI over WebDAV/AList, public PlaybackInfo and delivery, SQLite return, Native changed subtitle and fresh PG.',
      observations: [], completeLibraryVerified: false, phaseAcceptance: false, releaseAcceptance: false };
    const observeSami = (stage: string, selectedDatabase: PostgresDatabase | SqliteDatabase, origin: string, source: Buffer<ArrayBuffer>) => observeSamiMediaConsumer({ stage, database: selectedDatabase, origin,
      source, token, itemId: id, identityRoot: readable, signal: t.signal, observations: samiConsumers.observations });
    const samiFallbackConsumers = { scope: 'Normally discovered .sami with real SRT conversion, persistent cache and Native/fresh PG exchange over WebDAV/AList.',
      observations: [], restoredCaches: [], completeLibraryVerified: false, phaseAcceptance: false, releaseAcceptance: false };
    const observeSamiFallback = (stage: string, selectedDatabase: PostgresDatabase | SqliteDatabase, origin: string, source: Buffer<ArrayBuffer>, dataPath: string | undefined) => observeSamiFallbackMediaConsumer({ stage, database: selectedDatabase, origin,
      source, token, itemId: id, identityRoot: readable, dataPath, signal: t.signal, observations: samiFallbackConsumers.observations });
    const userRootDirectory = path.join(programDataPath, 'root/default'); await mkdir(userRootDirectory, { recursive: true });
    const libraryDirectory = path.join(programDataPath, 'data/root/default/Return'); await mkdir(libraryDirectory, { recursive: true });
    await writeFile(path.join(libraryDirectory, 'options.xml'), `<LibraryOptions><Enabled>true</Enabled><EnableEmbeddedTitles>true</EnableEmbeddedTitles><EnableRealtimeMonitor>false</EnableRealtimeMonitor><PathInfos><MediaPathInfo><Path>${readable}</Path></MediaPathInfo></PathInfos><TypeOptions><TypeOptions><Type>Movie</Type><MetadataFetchers/><ImageFetchers/></TypeOptions></TypeOptions></LibraryOptions>`);
    const userRootId = nativeGuid(getNewItemId(userRootDirectory, 'MediaBrowser.Controller.Entities.UserRootFolder', identityOptions));
    const collectionId = nativeGuid(getNewItemId(libraryDirectory, 'MediaBrowser.Controller.Entities.CollectionFolder', identityOptions));
    const folder = sqlite.rows('BaseItems', { where: { Id: movie.ParentId } })[0]; assert.ok(folder);
    sqlite.update('BaseItems', { Id: folder.Id }, { Path: readable });
    sqlite.upsert('BaseItems', { ...folder, Id: userRootId, Type: 'MediaBrowser.Controller.Entities.UserRootFolder', Name: 'Media Folders',
      Path: userRootDirectory, ParentId: null, TopParentId: null, Data: '{"IsRoot":true}' });
    sqlite.upsert('BaseItems', { ...folder, Id: collectionId, Type: 'MediaBrowser.Controller.Entities.CollectionFolder', Name: 'Return',
      Path: path.join('%AppDataPath%', 'root', 'default', 'Return'), ParentId: userRootId, TopParentId: null,
      Data: JSON.stringify({ CollectionType: 'movies', PhysicalFolderIds: [folder.Id], PhysicalLocationsList: [readable] }) });
    const stateId = sourceInstanceState.identity.serverId;
    const administratorIds = new Set(sqlite.rows('Permissions', { where: { Kind: 0, Value: true } })
      .map((permission) => (permission.UserId! as string).toLowerCase()));
    const token = sqlite.rows('Devices').find(device => device.AccessToken
      && typeof device.UserId === 'string' && administratorIds.has(device.UserId.toLowerCase()))?.AccessToken;
    assert.ok(token, 'The stopped native instance must contain an authenticated administrator device.');
    secrets.add((token as string));
    for (const table of ['MediaStreamInfos', 'AttachmentStreamInfos', 'Chapters', 'BaseItemImageInfos', 'BaseItemMetadataFields', 'BaseItemProviders', 'PeopleBaseItemMap', 'ItemValuesMap']) {
      const rows = sqlite.rows(table, { where: { ItemId: id } });
      for (const row of rows) {
        sqlite.delete(table, Object.fromEntries(tableDefinition(table).primaryKey.map(key => [key, row[key]] as const)));
      }
    }
    sqlite.update('BaseItems', { Id: id }, { Path: path.join(readable, 'feature.mkv'), Name: 'Before candidate refresh', IsLocked: false, IsInMixedFolder: false,
      RunTimeTicks: null, TotalBitrate: null, Data: '{"VideoType":"VideoFile"}', DateLastRefreshed: '0001-01-01 00:00:00', DateModified: '2000-01-01 00:00:00' });
    sqlite.insert('BaseItems', { ...movie, Id: negativeId, Path: path.join(missing, 'feature.mkv'), Name: 'Missing directory', IsLocked: true,
      IsInMixedFolder: false, Data: '{"VideoType":"VideoFile"}', RunTimeTicks: null, TotalBitrate: null });
    const returned = path.join(root, 'restored');
    const aggregate = sqlite.rows('BaseItems').find(item => item.Type === 'MediaBrowser.Controller.Entities.AggregateFolder');
    if (aggregate) sqlite.update('BaseItems', { Id: aggregate.Id }, { Path: path.join(working, 'data/root') });
    const port = 18365 + index;
    const config = path.join(working, 'config/network.xml');
    await writeFile(config, (await readFile(config, 'utf8')).replace(/<(InternalHttpPort|PublicHttpPort)>\d+<\/\1>/gu, (_, tag) => `<${tag}>${port}</${tag}>`));
    const writableSqlite = sqlite; sqlite = null;
    writableSqlite.close();
    sqlite = new SqliteDatabase(sqlitePath, { readOnly: true, requireMigrationHistory: true });
    const originInstanceState = await discoverInstanceState({ instanceRoot: working });
    assert.equal(originInstanceState.identity.serverId, stateId);
    const instanceBinding = { serverId: stateId, originIdentityDigest: originInstanceState.identity.digest };
    const sourcePortableMountContract = {
      mounts: [
        { mountId: 'return-media', identityRoot: readable, accessRoot: '/media', pathStyle: hostPathStyle,
          caseSensitive: false, returnPolicy: 'required' },
        { mountId: 'missing-return-media', identityRoot: missing, accessRoot: '/missing-media', pathStyle: hostPathStyle,
          caseSensitive: false, returnPolicy: 'required' },
      ]
    };
    const targetPortableMountContract = sourcePortableMountContract;
    // Keep both native round-trip schemas within the production 40-byte identifier contract.
    const schemaNonce = randomUUID().replaceAll('-', '').slice(0, 24);
    const schema = `media_return_${schemaNonce}`;
    let database: Awaited<ReturnType<typeof PostgresDatabase.open>> | null | undefined, runtime: Awaited<ReturnType<typeof createTestRuntime>> | null | undefined, native: Awaited<ReturnType<typeof startNative>> | null, readback: InstanceType<typeof SqliteDatabase> | null, nativeDatabase: InstanceType<typeof SqliteDatabase> | null, reverseReadback: InstanceType<typeof SqliteDatabase> | null, reimportDatabase: Awaited<ReturnType<typeof PostgresDatabase.open>> | null | undefined, reimportRuntime: Awaited<ReturnType<typeof createTestRuntime>> | null | undefined, registry: InstanceType<typeof StorageRegistry>;
    let databaseOwner = 'none', reimportDatabaseOwner = 'none';
    let mainSchemaOwned = false, reimportSchemaOwned = false;
    let operationError: WeakKey | undefined;
    const cleanupErrors: WeakKey[] = [];
    const runtimeErrors: Array<{ method?: unknown; route?: unknown; phase?: unknown; error: unknown; }> = [] as { method?: unknown; route?: unknown; phase?: unknown; error: unknown; }[];
    const reimportRuntimeErrors: Array<{ method?: unknown; route?: unknown; phase?: unknown; error: unknown; }> = [] as { method?: unknown; route?: unknown; phase?: unknown; error: unknown; }[];
    const reimportSchema = `media_reimport_${schemaNonce}`;
    const candidateStorageRoot = storageProtocol === 'webdav' ? '/candidate-media' : '/Candidate';
    const returnedStorageRoot = storageProtocol === 'webdav' ? '/returned-media' : returnedAListRoot;
    const candidateNfoVirtual = '/media/movie.nfo';
    const returnedNfoVirtual = '/sidecar-state/movie.nfo';
    const readOwnedTrailer = async (baseUrl: string) => {
      const response = await fetch(`${baseUrl}/Items/${trailerId}?Fields=Path,MediaStreams`, {
        headers: { Authorization: `MediaBrowser Token="${token}"` }
      });
      return { status: response.status, bodyText: await response.text() };
    };
    const assertOwnedTrailer = (observation: { status: number; bodyText: string; }) => {
      assert.equal(observation.status, 200, observation.bodyText);
      const item = JSON.parse(observation.bodyText);
      assert.equal(nativeGuid(item.Id), trailerId); assert.equal(item.Path, trailerPath);
      assert.equal(item.Type, 'Trailer'); assert.equal(item.ExtraType, 'Trailer');
      assert.ok(!nonemptyId(item.ParentId)); assert.equal(BigInt(item.RunTimeTicks), mediaRunTimeTicks);
      assert.ok(item.MediaStreams.some((stream: { Type: string; Codec: string; Width: number; Height: number }) => stream.Type === 'Video' && stream.Codec === 'mpeg2video'
        && stream.Width === 720 && stream.Height === 480));
      return item;
    };
    const assertOwnedTrailerRow = (row: import('../../src/database/postgres-item-query-contracts.js').NativeItemRow | typeof ownedMaintenance['nativeStored']) => {
      assert.ok(row); assert.equal(row.OwnerId, id); assert.equal(row.ExtraType, 2); assert.equal(row.Path, trailerPath);
      assert.ok(!nonemptyId(row.ParentId)); assert.equal(BigInt(row.RunTimeTicks!), mediaRunTimeTicks);
    };
    const describeTransportTime = (metadata: StorageDirectoryEntry) => ({ metadata,
      modifiedCodePoints: metadata.modified == null ? null : [...String(metadata.modified)].map(value => value.codePointAt(0)),
      createdCodePoints: metadata.created == null ? null : [...String(metadata.created)].map(value => value.codePointAt(0)) });
    const observeNativeInputs = async (baseUrl: string, source: SqliteDatabase) => {
      const read = async (endpoint: string) => {
        const response = await fetch(baseUrl + endpoint, { headers: { Authorization: `MediaBrowser Token="${token}"` } });
        return { status: response.status, bodyText: await response.text() };
      };
      return { configuration: await read('/System/Configuration'),
        directory: await read('/Environment/DirectoryContents?path=' + encodeURIComponent(readable) + '&includeFiles=true&includeDirectories=true'),
        physicalEntries: (await readdir(readable, { withFileTypes: true })).map(entry => ({ name: entry.name, isDirectory: entry.isDirectory() })),
        owner: (await source.rows('BaseItems', { where: { Id: id } }))[0],
        owned: await source.rows('BaseItems', { where: { OwnerId: id } }) };
    };
    const assertNativeInputs = (observation: { configuration: { status: unknown; bodyText: string }; directory: { status: unknown; bodyText: undefined | string | Error } }) => {
      assert.equal(observation.configuration.status, 200, observation.configuration.bodyText);
      assert.equal(JSON.parse(observation.configuration.bodyText).EnableCaseSensitiveItemIds, enableCaseSensitiveItemIds);
      assert.equal(observation.directory.status, 200, observation.directory.bodyText);
    };
    try {
      registry = new StorageRegistry();
      registry.registerType('memory', () => new MemoryStorageAdapter());
      registry.registerType('alist', (config: import('../../plugins/alist/adapter.js').AListConfiguration) => new AListAdapter(config, { resolveCredential: async () => actual.token }));
      registry.registerType('webdav', (config: import('../../plugins/webdav/adapter.js').WebDavConfiguration) => new WebDavAdapter(config, { resolveCredential: async () => actualWebDav.authorization }));
      await registry.createInstance('return-media', storageProtocol, storageProtocol === 'webdav'
        ? { baseUrl: actualWebDav.baseUrl, credentialRef: 'isolated', capabilities: { create: true } }
        : { baseUrl: actual.baseUrl, credentialRef: 'isolated', capabilities: { create: true, replace: true } });
      const vfs = new VirtualFileSystem(registry); vfs.mount({ path: '/media', instanceId: 'return-media', root: candidateStorageRoot, capabilities: {} });
      vfs.mount({ path: '/sidecar-state', instanceId: 'return-media', root: returnedStorageRoot, capabilities: { create: true } });
      const identityMap = new IdentityAccessMap();
      identityMap.addPrefix({ identityRoot: readable, accessRoot: '/media', style: hostPathStyle, returnAccess: 'Native physical directory and actual local media proxy mount' });
      identityMap.bind(negativeId, '/media/feature.mkv');
      database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true });
      databaseOwner = 'branch'; mainSchemaOwned = true;
      phase('candidate-database-transfer-start');
      await transferDatabase(sqlite, database, { instanceBinding, portableMountContract: sourcePortableMountContract });
      // The production runtime now uses PostgreSQL. Release the consumed
      // exchange reader before freezing the stopped instance for packaging.
      sqlite.close(); sqlite = null;
      ownedMaintenance.initial.before = await database.rows('BaseItems', { where: { Id: trailerId } });
      assert.deepEqual(ownedMaintenance.initial.before, []);
      const libraryOptions = Object.fromEntries((await database.rows('BaseItems')).filter(item => item.Type.endsWith('.CollectionFolder')).map((item): [string, LibraryOptions] => [item.Id.replaceAll('-', '').toLowerCase(), { ...defaultLibraryOptions(), EnableEmbeddedTitles: true, TypeOptions: [{ Type: 'Movie', MetadataFetchers: [], ImageFetchers: [] }] }]));
      ownedMaintenance.input.libraryOptions = libraryOptions;
      ownedMaintenance.input.nodeDirectory = await vfs.list('/media');
      ownedMaintenance.input.owner = (await database.rows('BaseItems', { where: { Id: id } }))[0];
      const ignoreIdentityMap = await knownAncestorIgnoreIdentityMap({ registry, vfs, identityMap, identityRoots: [readable],
        namespace: `native-media-${storageProtocol}-initial` });
      ownedMaintenance.initial.transport = describeTransportTime(await vfs.stat('/media/feature-trailer.mkv'));
      phase('candidate-runtime-create-start');
      runtime = await createTestRuntime(testDouble<NonNullable<Parameters<typeof createTestRuntime>[0]>>({ database, vfs, identityMap, ignoreIdentityMap, serverId: stateId, programDataPath: path.join(working, 'data'),
        configuration: nodeConfiguration, libraryOptions,
        onError: (error, context: { request: { method: unknown; url: unknown }; phase: unknown }) => runtimeErrors.push({ error: errorValue(error),
          ...(context?.request ? { method: context.request.method, route: context.request.url, phase: context.phase } : {}) }) }));
      databaseOwner = 'runtime';
      phase('candidate-runtime-created');
      const context = (await runtime.metadata!.loadContext(id) as (import('../../src/library/metadata-context.js').LibraryMetadataContext) & { libraryOptions: { EnableEmbeddedTitles: unknown } });
      try {
        assert.deepEqual(context.collectionFolders!.map(item => item.Id), [collectionId]); assert.equal(context.libraryOptions.EnableEmbeddedTitles, true);
      } finally { await context.dispose(); }
      phase('inspection-context-released');
      const candidateBase = `http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`;
      ownedMaintenance.initial.beforeHttp = await readOwnedTrailer(candidateBase);
      assert.equal(ownedMaintenance.initial.beforeHttp.status, 404, ownedMaintenance.initial.beforeHttp.bodyText);
      phase('candidate-refresh-start');
      const refresh = await fetch(`${candidateBase}/Items/${id}/Refresh?metadataRefreshMode=FullRefresh&imageRefreshMode=None&replaceAllMetadata=true`, { method: 'POST', headers: { Authorization: `MediaBrowser Token="${token}"` } });
      assert.equal(refresh.status, 204, await refresh.text()); await runtime.metadata!.drain();
      phase('candidate-refresh-drained');
      ownedMaintenance.initial.after = (await database.rows('BaseItems', { where: { Id: trailerId } }))[0];
      assertOwnedTrailerRow(ownedMaintenance.initial.after);
      ownedMaintenance.initial.afterHttp = await readOwnedTrailer(candidateBase);
      assertOwnedTrailer(ownedMaintenance.initial.afterHttp);
      const changed = (await database.rows('BaseItems', { where: { Id: id } }))[0];
      assert.equal(changed.Name, 'Current candidate embedded title', json({ storageProtocol, runtimeErrors }));
      assert.equal(changed.RunTimeTicks, mediaRunTimeTicks); assert.equal(changed.IsInMixedFolder, false);
      await writeFile(path.join(candidateMedia, 'movie.nfo'), candidateNfo);
      const streams = await database.rows('MediaStreamInfos', { where: { ItemId: id } });
      const externalAss = streams.find(stream => stream.StreamType === 2 && stream.IsExternal && /\.ass$/i.test(stream.Path ?? ''));
      const externalSrt = streams.find(stream => stream.StreamType === 2 && stream.IsExternal && /\.srt$/i.test(stream.Path ?? ''));
      const externalSsa = streams.find(stream => stream.StreamType === 2 && stream.IsExternal && /\.ssa$/i.test(stream.Path ?? ''));
      const externalVtt = streams.find(stream => stream.StreamType === 2 && stream.IsExternal && /\.vtt$/i.test(stream.Path ?? ''));
      const externalSami = streams.find(stream => stream.StreamType === 2 && stream.IsExternal && /\.smi$/i.test(stream.Path ?? ''));
      const externalSamiFallback = streams.find(stream => stream.StreamType === 2 && stream.IsExternal && /\.sami$/i.test(stream.Path ?? ''));
      assert.ok(externalAss); assert.ok(externalSrt); assert.ok(externalSsa); assert.ok(externalVtt); assert.ok(externalSami); assert.ok(externalSamiFallback);
      const nodeSami = await observeSami('node-discovered', database, candidateBase, samiSubtitle);
      const nodeSamiFallback = await observeSamiFallback('node-discovered', database, candidateBase, samiSubtitle, runtime.applicationPaths.dataPath);
      assert.equal(nodeSamiFallback.cache!.before.cache.exists, false, 'The first normally discovered SAMI conversion starts without a persistent SRT.');
      assert.equal(nodeSamiFallback.cache!.before.metadata.exists, false, 'The first normally discovered SAMI conversion starts without a source fingerprint.');
      assert.deepEqual(await readFile(path.join(candidateMedia, samiFallbackMediaFilename)), samiSubtitle);
      // The negative item carries the same metadata but deliberately has no native filesystem directory.
      for (const stream of streams) await database.insert('MediaStreamInfos', { ...stream, ItemId: negativeId, Path: stream.Path?.replace(readable, missing) ?? null });
      await database.update('BaseItems', { Id: negativeId }, { RunTimeTicks: changed.RunTimeTicks, TotalBitrate: changed.TotalBitrate, Width: changed.Width, Height: changed.Height,
        Data: changed.Data!.replaceAll(readable.replaceAll('\\', '\\\\'), missing.replaceAll('\\', '\\\\')) });
      const entry = (itemId: string, identityRoot: string, nfoBytes?: Buffer<ArrayBuffer>, samiBytes = samiSubtitle) => ({ itemId, identityPath: path.join(identityRoot, 'feature.mkv'), identityRoot,
        enumeration: { kind: 'native-filesystem', root: identityRoot }, read: { kind: 'native-local-media-proxy' }, expected: expected(media, true),
        sidecars: [
          { kind: 'subtitle', identityPath: path.join(identityRoot, 'feature.de.ass'), streamIndex: externalAss.StreamIndex, read: { kind: 'native-subtitle-original' }, expected: expected(assSubtitle) },
          { kind: 'subtitle', identityPath: path.join(identityRoot, 'feature.en.forced.srt'), streamIndex: externalSrt.StreamIndex, read: { kind: 'native-subtitle-original' }, expected: expected(srtSubtitle) },
          { kind: 'subtitle', identityPath: path.join(identityRoot, 'feature.ja.ssa'), streamIndex: externalSsa.StreamIndex, read: { kind: 'native-subtitle-original' }, expected: expected(ssaSubtitle) },
          { kind: 'subtitle', identityPath: path.join(identityRoot, 'feature.fr.vtt'), streamIndex: externalVtt.StreamIndex, read: { kind: 'native-subtitle-original' }, expected: expected(vttSubtitle) },
          { kind: 'subtitle', identityPath: path.join(identityRoot, samiMediaFilename), streamIndex: externalSami.StreamIndex, read: { kind: 'native-subtitle-original' }, expected: expected(samiBytes) },
          ...(nfoBytes ? [{ kind: 'nfo', identityPath: path.join(identityRoot, 'movie.nfo'), read: { kind: 'native-filesystem-sidecar' },
            stateAssetId: 'movie-nfo', expected: expected(nfoBytes) }] : []),
        ] });
      const plan = { scope: 'explicit-items', items: [entry(id, readable, candidateNfo), entry(negativeId, missing)] };
      const trailerPlan = { scope: 'explicit-items', items: [{ itemId: trailerId, identityPath: trailerPath, identityRoot: readable,
        enumeration: { kind: 'native-filesystem', root: readable }, read: { kind: 'native-local-media-proxy' },
        expected: expected(media, true), sidecars: [] }] };
      phase('candidate-runtime-close-start');
      const stoppedRuntime = runtime, runtimeClose = stoppedRuntime.close();
      try { await runtimeClose; phase('candidate-runtime-closed'); }
      finally {
        runtime = null;
        if (databaseOwner === 'runtime') {
          database = null; databaseOwner = 'closed';
        }
      }
      database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema });
      databaseOwner = 'branch';
      const instanceState = await discoverInstanceState({ instanceRoot: working });
      assert.equal(instanceState.identity.serverId, stateId);
      assert.deepEqual(await database.readInstanceBinding(), instanceBinding);
      await writeFile(path.join(root, 'capture-source-generation.json'), json({
        importSource: originInstanceState.identity.databaseGeneration,
        stoppedSource: instanceState.identity.databaseGeneration,
      }), { flag: 'wx' });
      const captureSession = createIsolatedOfflineCopyCaptureSession({
        instanceState,
        ownerId: `native-media-access-${storageProtocol}`,
        assertHeld: async () => {
          await stoppedRuntime.close();
          await runtimeClose;
          assert.ok(stoppedRuntime.networkHost.listeners.every(entry => !entry.server.listening));
          assert.equal(database!.inTransaction, false);
        },
      });
      let captured: Awaited<ReturnType<typeof createStatePackage>>;
      const beforeCapture = await databaseDigest(database);
      try {
        captured = await createStatePackage({ database, destination: path.join(root, 'package'), instanceState, captureSession,
          baseline: 'Frozen current Jellyfin including local modifications', mediaAccess: plan,
          targetPortableMountContract,
          remoteState: { vfs, assets: [{ assetId: 'movie-nfo', virtualPath: candidateNfoVirtual, restorePath: 'movie.nfo', kind: 'nfo' }] } });
      } catch (error) {
        const initialObservation = { failure: errorValue(error), expected: instanceState.identity.databaseGeneration };
        const observation: typeof initialObservation & { observed?: import('../../src/migration/instance-state-contracts.js').DatabaseGeneration; discoveryFailure?: ReturnType<typeof errorValue> } = initialObservation;
        try { observation.observed = (await discoverInstanceState({ instanceRoot: working })).identity.databaseGeneration; }
        catch (diagnostic) { observation.discoveryFailure = errorValue(diagnostic); }
        try { await writeFile(path.join(root, 'capture-source-generation-failure.json'), json(observation), { flag: 'wx' }); }
        catch (diagnostic) { throw new AggregateError([error, diagnostic], (failureProperty(error, 'message') as string), { cause: error }); }
        throw error;
      }
      assert.deepEqual(await databaseDigest(database), beforeCapture,
        'Capturing a portable database must preserve every source table.');
      assert.deepEqual(captured.source.database.tables, beforeCapture);
      const packaged = new SqliteDatabase(path.join(root, 'package/jellyfin.db'), { readOnly: true });
      try {
        assert.deepEqual(await databaseDigest(packaged), captured.database.tables);
        assert.equal(packaged.rows('BaseItems', { where: { Id: userRootId } })[0].Path, userRootDirectory);
        assert.equal(packaged.rows('BaseItems', { where: { Id: collectionId } })[0].Path,
          path.join('%AppDataPath%', 'root', 'default', 'Return'));
        assert.equal(packaged.rows('BaseItems', { where: { Id: id } })[0].Path, changed.Path);
        if (aggregate) assert.equal(packaged.rows('BaseItems', { where: { Id: aggregate.Id } })[0].Path,
          path.join(working, 'data/root'));
      } finally { packaged.close(); }
      assert.deepEqual(captured.database.portableMountContract!.mounts.map(mount => mount.mountId),
        ['missing-return-media', 'return-media'], 'portable mount contracts use canonical mountId order');
      const restored = await restoreStatePackage(path.join(root, 'package'), returned); assert.equal(restored.mediaAccessVerified, false);
      const returnedInstanceState = await discoverInstanceState({ instanceRoot: returned });
      assert.equal(returnedInstanceState.identity.serverId, stateId);
      await assertRestoredSamiCache({ stage: 'pg-to-native-state-package', dataPath: path.join(returned, 'data/data'),
        expected: nodeSamiFallback, observations: samiFallbackConsumers.restoredCaches });
      const initialRemoteRestore = await restoreRemoteStatePackage(path.join(root, 'package'), { vfs, targets: { 'movie-nfo': returnedNfoVirtual } });
      assert.equal(initialRemoteRestore.complete, true); assert.deepEqual(await readFile(path.join(readable, 'movie.nfo')), candidateNfo);
      await writeFile(path.join(root, 'initial-nfo-restore.json'), json(initialRemoteRestore));
      readback = new SqliteDatabase(path.join(returned, 'data/data/jellyfin.db'), { readOnly: true });
      assert.deepEqual(await databaseDigest(readback), restored.databaseProjection.tables);
      assert.equal(readback.rows('BaseItems', { where: { Id: userRootId } })[0].Path, path.join(returned, 'data/root/default'));
      assert.equal(readback.rows('BaseItems', { where: { Id: collectionId } })[0].Path,
        path.join('%AppDataPath%', 'root', 'default', 'Return'));
      assert.equal(readback.rows('BaseItems', { where: { Id: id } })[0].Path, changed.Path);
      if (aggregate) assert.equal(readback.rows('BaseItems', { where: { Id: aggregate.Id } })[0].Path,
        path.join(returned, 'data/root'));
      // Provision an independent synthetic return drive, without including media bytes in the state package.
      await writeFile(path.join(readable, 'feature.mkv'), media);
      await writeFile(trailerPath, media);
      await writeFile(path.join(readable, 'feature.de.ass'), assSubtitle);
      await writeFile(path.join(readable, 'feature.en.forced.srt'), srtSubtitle);
      await writeFile(path.join(readable, 'feature.ja.ssa'), ssaSubtitle);
      await writeFile(path.join(readable, 'feature.fr.vtt'), vttSubtitle);
      await writeFile(path.join(readable, samiMediaFilename), samiSubtitle);
      await writeFile(path.join(readable, samiFallbackMediaFilename), samiSubtitle);
      await actual.api('admin/setting/save', [{ key: 'sign_all', value: String(storageProtocol === 'webdav'), type: 'bool', group: 4, flag: 1 }]);
      native = await startNative(returned, port, token, { evidenceDirectory: root });
      const detailsResponse = await fetch(`${native.baseUrl}/Items?Ids=${id}&Fields=Path&Recursive=true`, { headers: { Authorization: `MediaBrowser Token="${token}"` } });
      assert.equal(detailsResponse.status, 200);
      const details = await detailsResponse.json();
      await writeFile(path.join(root, 'native-item.json'), json(details));
      assert.equal(details.Items[0].Name, changed.Name); assert.equal(details.Items[0].Path, changed.Path); assert.equal(BigInt(details.Items[0].RunTimeTicks), changed.RunTimeTicks);
      if (storageProtocol === 'webdav') {
        const signed = await verifyNativeMediaAccess({ ...plan, items: [plan.items[0]] }, { database: readback, baseUrl: native.baseUrl, accessToken: (token as string) });
        await writeFile(path.join(root, 'native-signed-access.json'), json(signed).replaceAll((token as string | RegExp), '[isolated token redacted]'));
        // LocalMediaProxy deliberately emits a stable, unsigned /d URL. AList's
        // sign_all policy must therefore block byte and subtitle reads without
        // changing Jellyfin's independent native directory enumeration.
        assert.equal(signed.items[0].enumeration[0].verified, true);
        assert.equal(signed.items[0].playbackInfo.verified, true);
        assert.equal(signed.items[0].original.verified, false);
        assert.equal(signed.items[0].range.verified, false);
        assert.equal(signed.items[0].sidecars.filter(sidecar => sidecar.kind === 'subtitle').every(sidecar => !sidecar.verified), true);
        await actual.api('admin/setting/save', [{ key: 'sign_all', value: 'false', type: 'bool', group: 4, flag: 1 }]);
        await writeFile(path.join(directory, 'isolated-alist-access.json'), json({ address: '127.0.0.1', port: 5244,
          unsignedProxyRejectedBySignAll: true, signAllResetForRemainingChecks: true, allMediaSynthetic: true }));
      }
      ownedMaintenance.nativeBefore = await observeNativeInputs(native.baseUrl, readback);
      assertNativeInputs(ownedMaintenance.nativeBefore);
      const nativeNfoRefreshStatus = await refreshNative(native.baseUrl, token, id);
      const nativeNfoItem = await waitNativeItem(native.baseUrl, token, id, (item: { Overview: string; ProviderIds: { Tmdb?: string } }) => item.Overview === 'Candidate NFO overview & exact bytes.'
        && item.ProviderIds?.Tmdb === '919191');
      assert.equal(nativeNfoItem.Name, 'Current candidate embedded title');
      await writeFile(path.join(root, 'native-nfo-item.json'), json(nativeNfoItem));
      assert.deepEqual(await readFile(path.join(readable, 'movie.nfo')), candidateNfo);
      ownedMaintenance.nativeAfter = await observeNativeInputs(native.baseUrl, readback);
      const nativeTrailer = await readOwnedTrailer(native.baseUrl);
      await writeFile(path.join(root, 'owned-native-trailer.json'), json(nativeTrailer));
      assertNativeInputs(ownedMaintenance.nativeAfter); assertOwnedTrailer(nativeTrailer);
      const nativeTrailerAccess = await verifyNativeMediaAccess(trailerPlan, { database: readback, baseUrl: native.baseUrl, accessToken: (token as string) });
      await writeFile(path.join(root, 'owned-native-trailer-access.json'), json(nativeTrailerAccess).replaceAll((token as string | RegExp), '[isolated token redacted]'));
      assert.equal(nativeTrailerAccess.items[0].verified, true);
      const report = await verifyNativeMediaAccess(plan, { database: readback, baseUrl: native.baseUrl, accessToken: (token as string) });
      await writeFile(path.join(root, 'native-media-access.json'), json(report).replaceAll((token as string | RegExp), '[isolated token redacted]'));
      assert.equal(report.items[0].verified, true, json(report.items[0]));
      assert.equal(report.items[0].sidecars.find(sidecar => sidecar.kind === 'nfo')?.verified, true);
      const nativeSami = await observeSami('native-return-and-refresh', readback, native.baseUrl, samiSubtitle);
      assertSameSamiMediaConsumer(nativeSami, nodeSami);
      const nativeSamiFallback = await observeSamiFallback('native-return-and-refresh', readback, native.baseUrl, samiSubtitle, path.join(returned, 'data/data'));
      assertSameSamiMediaConsumer(nativeSamiFallback, nodeSamiFallback);
      assert.deepEqual(await readFile(path.join(readable, samiFallbackMediaFilename)), samiSubtitle);
      assert.equal(report.items[1].verified, false); assert.equal(report.items[1].original.verified, false); assert.equal(report.items[1].range.verified, false);
      assert.equal(report.items[1].sidecars.every(sidecar => !sidecar.verified), true);
      assert.equal(report.items[1].enumeration[0].verified, false); assert.equal(report.declaredItemsVerified, false); assert.equal(report.completeLibraryVerified, false);

      readback.close(); readback = null;
      await native.stop(); native = null;
      const changedRefreshDatabase = new SqliteDatabase(path.join(returned, 'data/data/jellyfin.db'), { requireMigrationHistory: true });
      try {
        changedRefreshDatabase.update('BaseItems', { Id: id }, { Overview: null });
        for (const provider of changedRefreshDatabase.rows('BaseItemProviders', { where: { ItemId: id } }).filter(provider => provider.ProviderId === 'Tmdb')) {
          changedRefreshDatabase.delete('BaseItemProviders', { ItemId: provider.ItemId, ProviderId: provider.ProviderId });
        }
      } finally {
        changedRefreshDatabase.close();
      }
      await writeFile(path.join(readable, 'movie.nfo'), nativeChangedNfo);
      await writeFile(path.join(readable, samiMediaFilename), nativeChangedSami);
      await writeFile(path.join(readable, samiFallbackMediaFilename), nativeChangedSami);
      const future = new Date(Date.now() + 120000); await utimes(path.join(readable, 'movie.nfo'), future, future);
      await utimes(path.join(readable, samiMediaFilename), future, future);
      await utimes(path.join(readable, samiFallbackMediaFilename), future, future);
      native = await startNative(returned, port, token, { evidenceDirectory: root, evidenceName: 'native-changed-process' });
      const nativeChangedRefreshStatus = await refreshNative(native.baseUrl, token, id);
      const nativeChangedItem = await waitNativeItem(native.baseUrl, token, id, (item: { Overview: string; ProviderIds: { Tmdb?: string } }) => item.Overview === 'Native changed overview & reverse migration.'
        && item.ProviderIds?.Tmdb === '929292');
      assert.equal(nativeChangedItem.Name, 'Current candidate embedded title');
      await writeFile(path.join(root, 'native-changed-nfo-item.json'), json(nativeChangedItem));
      assert.deepEqual(await readFile(path.join(readable, 'movie.nfo')), nativeChangedNfo);
      const changedNativeInput = new SqliteDatabase(path.join(returned, 'data/data/jellyfin.db'), { readOnly: true, requireMigrationHistory: true });
      let changedNativeSami: Awaited<ReturnType<typeof import('./helpers/sami-media-consumer.ts').observeSamiMediaConsumer>>, changedNativeSamiFallback: Awaited<ReturnType<typeof import('./helpers/sami-media-consumer.ts').observeSamiMediaConsumer>>;
      try {
        changedNativeSami = await observeSami('native-changed-source', changedNativeInput, native.baseUrl, nativeChangedSami);
        changedNativeSamiFallback = await observeSamiFallback('native-changed-source', changedNativeInput, native.baseUrl, nativeChangedSami, path.join(returned, 'data/data'));
      }
      finally { changedNativeInput.close(); }
      assert.notEqual(changedNativeSami.cues!.sha256, nativeSami.cues!.sha256, 'A real Native source change reaches public subtitle consumers.');
      assert.notEqual(changedNativeSamiFallback.cues!.sha256, nativeSamiFallback.cues!.sha256, 'A real Native source change invalidates the persisted SRT consumer.');
      assert.deepEqual(await readFile(path.join(readable, samiFallbackMediaFilename)), nativeChangedSami);
      const stoppedNative = native;
      const nativeStopReceipt = await stoppedNative.stop(); native = null;

      nativeDatabase = new SqliteDatabase(path.join(returned, 'data/data/jellyfin.db'), { readOnly: true, requireMigrationHistory: true });
      const nativeStored = (await nativeDatabase.rows('BaseItems', { where: { Id: id } }))[0];
      ownedMaintenance.nativeStored = ((await nativeDatabase.rows('BaseItems', { where: { Id: trailerId } }))[0] as undefined | { OwnerId: unknown; ExtraType: unknown; Path: unknown; ParentId: unknown; RunTimeTicks: string | number | bigint | boolean; });
      assertOwnedTrailerRow(ownedMaintenance.nativeStored);
      const nativeProviders = Object.fromEntries((await nativeDatabase.rows('BaseItemProviders', { where: { ItemId: id } })).map(row => [row.ProviderId, row.ProviderValue] as const));
      assert.equal(nativeStored.Name, nativeChangedItem.Name); assert.equal(nativeStored.Overview, nativeChangedItem.Overview); assert.equal(nativeProviders.Tmdb, '929292');
      const reversePlan = { scope: 'explicit-items', items: [entry(id, readable, nativeChangedNfo, nativeChangedSami), entry(negativeId, missing)] };
      const reversePackage = path.join(root, 'reverse-package');
      const nativeInstanceState = await discoverInstanceState({ instanceRoot: returned });
      assert.equal(nativeInstanceState.identity.serverId, stateId);
      assert.equal(stoppedNative.instanceRoot, path.resolve(returned));
      const nativeCaptureSession = createStoppedServiceCaptureSession({
        instanceState: nativeInstanceState,
        receipt: nativeStopReceipt,
        assertStopped: () => stoppedNative.assertStopped(),
      });
      const beforeReverseCapture = await databaseDigest(nativeDatabase);
      const reverseCaptured = await createStatePackage({ database: nativeDatabase, destination: reversePackage, instanceState: nativeInstanceState,
        captureSession: nativeCaptureSession, baseline: 'Frozen current Jellyfin including local modifications', mediaAccess: reversePlan,
        remoteState: { vfs, assets: [{ assetId: 'movie-nfo', virtualPath: returnedNfoVirtual, restorePath: 'movie.nfo', kind: 'nfo' }] } });
      assert.deepEqual(await databaseDigest(nativeDatabase), beforeReverseCapture);
      assert.deepEqual(reverseCaptured.source.database.tables, beforeReverseCapture);
      nativeDatabase.close(); nativeDatabase = null;
      const reverseReturned = path.join(root, 'reverse-restored');
      const reverseRestored = await restoreStatePackage(reversePackage, reverseReturned);
      const reverseReturnedInstanceState = await discoverInstanceState({ instanceRoot: reverseReturned });
      assert.equal(reverseReturnedInstanceState.identity.serverId, stateId);
      await assertRestoredSamiCache({ stage: 'native-to-pg-state-package', dataPath: path.join(reverseReturned, 'data/data'),
        expected: changedNativeSamiFallback, observations: samiFallbackConsumers.restoredCaches });
      reverseReadback = new SqliteDatabase(path.join(reverseReturned, 'data/data/jellyfin.db'), { readOnly: true });
      assert.deepEqual(await databaseDigest(reverseReadback), reverseRestored.databaseProjection.tables);
      assert.equal(reverseReadback.rows('BaseItems', { where: { Id: userRootId } })[0].Path, path.join(reverseReturned, 'data/root/default'));
      assert.equal(reverseReadback.rows('BaseItems', { where: { Id: id } })[0].Path, changed.Path);
      if (aggregate) assert.equal(reverseReadback.rows('BaseItems', { where: { Id: aggregate.Id } })[0].Path,
        path.join(reverseReturned, 'data/root'));
      reverseReadback.close(); reverseReadback = null;
      await rm(path.join(readable, 'movie.nfo'));
      const reverseRemoteRestore = await restoreRemoteStatePackage(reversePackage, { vfs, targets: { 'movie-nfo': returnedNfoVirtual } });
      assert.equal(reverseRemoteRestore.complete, true); assert.deepEqual(await readFile(path.join(readable, 'movie.nfo')), nativeChangedNfo);
      await writeFile(path.join(root, 'reverse-nfo-restore.json'), json(reverseRemoteRestore));

      const reverseFixtureDatabase = new SqliteDatabase(path.join(reverseReturned, 'data/data/jellyfin.db'), { requireMigrationHistory: true });
      try {
        reverseFixtureDatabase.update('BaseItems', { Id: id }, { Overview: null, IsLocked: false });
        for (const provider of reverseFixtureDatabase.rows('BaseItemProviders', { where: { ItemId: id } }).filter(provider => provider.ProviderId === 'Tmdb')) {
          reverseFixtureDatabase.delete('BaseItemProviders', { ItemId: provider.ItemId, ProviderId: provider.ProviderId });
        }
      } finally {
        reverseFixtureDatabase.close();
      }
      native = await startNative(reverseReturned, port, token, { evidenceDirectory: root, evidenceName: 'reverse-native-process' });
      const reverseInput = new SqliteDatabase(path.join(reverseReturned, 'data/data/jellyfin.db'), { readOnly: true });
      try { ownedMaintenance.reverseNativeBefore = await observeNativeInputs(native.baseUrl, reverseInput); }
      finally { reverseInput.close(); }
      assertNativeInputs(ownedMaintenance.reverseNativeBefore);
      const reverseNativeRefreshStatus = await refreshNative(native.baseUrl, token, id);
      const reverseNativeItem = await waitNativeItem(native.baseUrl, token, id, (item: { Overview: string; ProviderIds: { Tmdb?: string } }) => item.Overview === 'Native changed overview & reverse migration.'
        && item.ProviderIds?.Tmdb === '929292');
      assert.equal(reverseNativeItem.Name, 'Current candidate embedded title');
      await writeFile(path.join(root, 'reverse-native-nfo-item.json'), json(reverseNativeItem));
      reverseReadback = new SqliteDatabase(path.join(reverseReturned, 'data/data/jellyfin.db'), { readOnly: true });
      ownedMaintenance.reverseNativeAfter = await observeNativeInputs(native.baseUrl, reverseReadback);
      const reverseNativeTrailer = await readOwnedTrailer(native.baseUrl);
      await writeFile(path.join(root, 'reverse-owned-native-trailer.json'), json(reverseNativeTrailer));
      assertNativeInputs(ownedMaintenance.reverseNativeAfter); assertOwnedTrailer(reverseNativeTrailer);
      const reverseTrailerAccess = await verifyNativeMediaAccess(trailerPlan, { database: reverseReadback, baseUrl: native.baseUrl, accessToken: (token as string) });
      await writeFile(path.join(root, 'reverse-owned-native-trailer-access.json'), json(reverseTrailerAccess).replaceAll((token as string | RegExp), '[isolated token redacted]'));
      assert.equal(reverseTrailerAccess.items[0].verified, true);
      const reverseReport = await verifyNativeMediaAccess(reversePlan, { database: reverseReadback, baseUrl: native.baseUrl, accessToken: (token as string) });
      await writeFile(path.join(root, 'reverse-native-media-access.json'), json(reverseReport).replaceAll((token as string | RegExp), '[isolated token redacted]'));
      assert.equal(reverseReport.items[0].verified, true, json(reverseReport.items[0])); assert.equal(reverseReport.completeLibraryVerified, false);
      assertSameSamiMediaConsumer(await observeSami('native-reverse-state-package', reverseReadback, native.baseUrl, nativeChangedSami), changedNativeSami);
      assertSameSamiMediaConsumer(await observeSamiFallback('native-reverse-state-package', reverseReadback, native.baseUrl, nativeChangedSami,
        path.join(reverseReturned, 'data/data')), changedNativeSamiFallback);
      reverseReadback.close(); reverseReadback = null;
      await native.stop(); native = null;
      // Complete the reverse sidecar path by importing the state actually used
      // by Jellyfin, then reading and refreshing its changed NFO through the
      // same independent protocol selected for this database branch.
      reverseReadback = new SqliteDatabase(path.join(reverseReturned, 'data/data/jellyfin.db'), { readOnly: true, requireMigrationHistory: true });
      const reimportInstanceState = await discoverInstanceState({ instanceRoot: reverseReturned });
      assert.equal(reimportInstanceState.identity.serverId, stateId);
      reimportDatabase = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema: reimportSchema, create: true });
      reimportDatabaseOwner = 'branch'; reimportSchemaOwned = true;
      const reimportSourceDigest = await databaseDigest(reverseReadback);
      await transferDatabase(reverseReadback, reimportDatabase, { instanceBinding: {
        serverId: reimportInstanceState.identity.serverId,
        originIdentityDigest: reimportInstanceState.identity.digest,
      }, portableMountContract: {
        mounts: [
          { mountId: 'return-media', identityRoot: readable, accessRoot: '/reimport-media', pathStyle: hostPathStyle,
            caseSensitive: false, returnPolicy: 'required' },
          { mountId: 'missing-return-media', identityRoot: missing, accessRoot: '/reimport-missing-media', pathStyle: hostPathStyle,
            caseSensitive: false, returnPolicy: 'required' },
        ]
      } });
      assert.deepEqual(await databaseDigest(reimportDatabase), reimportSourceDigest);
      reverseReadback.close(); reverseReadback = null;
      const reimportedItem = (await reimportDatabase.rows('BaseItems', { where: { Id: id } }))[0];
      assert.equal(reimportedItem.Name, reverseNativeItem.Name);
      assert.equal(reimportedItem.Overview, reverseNativeItem.Overview);
      assert.equal((await reimportDatabase.rows('BaseItemProviders', { where: { ItemId: id, ProviderId: 'Tmdb' } }))[0].ProviderValue, '929292');
      const reimportVfs = new VirtualFileSystem(registry);
      reimportVfs.mount({ path: '/reimport-media', instanceId: 'return-media', root: returnedStorageRoot, capabilities: {} });
      const reimportIdentityMap = new IdentityAccessMap();
      reimportIdentityMap.addPrefix({ identityRoot: readable, accessRoot: '/reimport-media', style: hostPathStyle, returnAccess: 'Verified native directory and network proxy mount' });
      const reimportIgnoreIdentityMap = await knownAncestorIgnoreIdentityMap({ registry, vfs: reimportVfs,
        identityMap: reimportIdentityMap, identityRoots: [readable], namespace: `native-media-${storageProtocol}-reimport` });
      ownedMaintenance.reimport.transport = describeTransportTime(await reimportVfs.stat('/reimport-media/feature-trailer.mkv'));
      ownedMaintenance.reimport.imported = (await reimportDatabase.rows('BaseItems', { where: { Id: trailerId } }))[0];
      assertOwnedTrailerRow(ownedMaintenance.reimport.imported);
      await reimportDatabase.update('BaseItems', { Id: trailerId }, { OwnerId: null, ParentId: folder.Id });
      ownedMaintenance.reimport.before = (await reimportDatabase.rows('BaseItems', { where: { Id: trailerId } }))[0];
      assert.equal(ownedMaintenance.reimport.before.OwnerId, null);
      assert.equal(nativeGuid(ownedMaintenance.reimport.before.ParentId), nativeGuid(folder.Id));
      await reimportDatabase.update('BaseItems', { Id: id }, { Overview: null, IsLocked: false });
      await reimportDatabase.delete('BaseItemProviders', { ItemId: id, ProviderId: 'Tmdb' });
      const reimportSettings = await inspectInstanceConfiguration(reverseReturned);
      const reimportConfiguration = { ...nodeConfiguration, EnableCaseSensitiveItemIds: (reimportSettings.configuration.EnableCaseSensitiveItemIds as undefined | boolean) };
      ownedMaintenance.reimport.configuration = reimportConfiguration;
      ownedMaintenance.reimport.directory = await reimportVfs.list('/reimport-media');
      assert.equal(reimportConfiguration.EnableCaseSensitiveItemIds, enableCaseSensitiveItemIds);
      reimportRuntime = await createTestRuntime(testDouble<NonNullable<Parameters<typeof createTestRuntime>[0]>>({ database: reimportDatabase, vfs: reimportVfs, identityMap: reimportIdentityMap,
        ignoreIdentityMap: reimportIgnoreIdentityMap, serverId: stateId, programDataPath: path.join(reverseReturned, 'data'),
        configuration: reimportConfiguration, libraryOptions,
        onError: (error, context: { request: { method: unknown; url: unknown }; phase: unknown }) => reimportRuntimeErrors.push({ error: errorValue(error),
          ...(context?.request ? { method: context.request.method, route: context.request.url, phase: context.phase } : {}) }) }));
      reimportDatabaseOwner = 'runtime';
      const reimportBase = `http://127.0.0.1:${reimportRuntime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`;
      assertSameSamiMediaConsumer(await observeSami('fresh-pg-before-refresh', reimportDatabase, reimportBase, nativeChangedSami), changedNativeSami);
      assertSameSamiMediaConsumer(await observeSamiFallback('fresh-pg-before-refresh', reimportDatabase, reimportBase, nativeChangedSami,
        reimportRuntime.applicationPaths.dataPath), changedNativeSamiFallback);
      ownedMaintenance.reimport.beforeHttp = await readOwnedTrailer(reimportBase);
      assert.equal(ownedMaintenance.reimport.beforeHttp.status, 200, ownedMaintenance.reimport.beforeHttp.bodyText);
      assert.equal(JSON.parse(ownedMaintenance.reimport.beforeHttp.bodyText).Path, trailerPath);
      assert.equal(nativeGuid(JSON.parse(ownedMaintenance.reimport.beforeHttp.bodyText).ParentId), nativeGuid(folder.Id));
      const reimportRefresh = await fetch(`${reimportBase}/Items/${id}/Refresh?metadataRefreshMode=FullRefresh&imageRefreshMode=None&replaceAllMetadata=false`, {
        method: 'POST', headers: { Authorization: `MediaBrowser Token="${token}"` }, signal: AbortSignal.timeout(5000),
      });
      assert.equal(reimportRefresh.status, 204, await reimportRefresh.text());
      await reimportRuntime.metadata!.drain();
      ownedMaintenance.reimport.after = (await reimportDatabase.rows('BaseItems', { where: { Id: trailerId } }))[0];
      assertOwnedTrailerRow(ownedMaintenance.reimport.after);
      ownedMaintenance.reimport.afterHttp = await readOwnedTrailer(reimportBase);
      assertOwnedTrailer(ownedMaintenance.reimport.afterHttp);
      const refreshedReimport = (await reimportDatabase.rows('BaseItems', { where: { Id: id } }))[0];
      assert.equal(refreshedReimport.Name, 'Current candidate embedded title');
      assert.equal(refreshedReimport.Overview, 'Native changed overview & reverse migration.');
      assert.equal((await reimportDatabase.rows('BaseItemProviders', { where: { ItemId: id, ProviderId: 'Tmdb' } }))[0].ProviderValue, '929292');
      assert.equal(refreshedReimport.RunTimeTicks, mediaRunTimeTicks);
      assertSameSamiMediaConsumer(await observeSami('fresh-pg-after-refresh', reimportDatabase, reimportBase, nativeChangedSami), changedNativeSami);
      assertSameSamiMediaConsumer(await observeSamiFallback('fresh-pg-after-refresh', reimportDatabase, reimportBase, nativeChangedSami,
        reimportRuntime.applicationPaths.dataPath), changedNativeSamiFallback);
      assert.deepEqual(await readFile(path.join(readable, samiFallbackMediaFilename)), nativeChangedSami);
      assert.deepEqual(await readFile(path.join(readable, 'movie.nfo')), nativeChangedNfo);
      const reimportMedia = await reimportVfs.openRead('/reimport-media/feature.mkv');
      try { const chunks: Array<Buffer<ArrayBuffer>> = []; for await (const chunk of reimportMedia.stream) chunks.push(Buffer.from(chunk)); assert.deepEqual(Buffer.concat(chunks), media); }
      finally { await reimportMedia.close(); }
      await writeFile(path.join(root, 'reverse-node-reimport.json'), json({ backend: 'postgres', databaseDigestEqual: true,
        id: refreshedReimport.Id, identityPath: refreshedReimport.Path, name: refreshedReimport.Name, overview: refreshedReimport.Overview,
        tmdb: '929292', runtimeTicks: refreshedReimport.RunTimeTicks, refreshStatus: reimportRefresh.status,
        nativeChangedNfoSha256: sha(nativeChangedNfo), mediaSha256: sha(media), storageProtocol,
        actualProtocolReadVerified: true, nativeReturnAccessProtocol: 'AList LocalMediaProxy over the same isolated media root',
        completeLibraryVerified: false }));
      phase('reimport-runtime-close-start');
      const ownedReimportRuntime = reimportRuntime;
      try { await ownedReimportRuntime.close(); phase('reimport-runtime-closed'); }
      finally {
        reimportRuntime = null;
        if (reimportDatabaseOwner === 'runtime') {
          reimportDatabase = null; reimportDatabaseOwner = 'closed';
        }
      }
      reports.push({ runtimeDatabase: 'postgres', storageProtocol, databaseDigestEqual: true, candidateRefreshHttpStatus: refresh.status, name: changed.Name, runtimeTicks: changed.RunTimeTicks,
        subtitleFormatsVerified: report.items[0].sidecars.filter(sidecar => sidecar.kind === 'subtitle').map(sidecar => sidecar.format), positiveVerified: report.items[0].verified,
        nativeCurrentItemFieldsVerified: true, nativeNfoRefreshStatus, nativeNfoFieldsVerified: true, nativeNfoBytesVerified: true,
        nativeNfoTitleValue: nativeNfoItem.Name, embeddedTitleRetained: true,
        nativeChangedRefreshStatus, nativeChangedNfoFieldsVerified: true, reverseRemoteRestoreVerified: true, reverseNativeRefreshStatus,
        reverseNativeFieldsVerified: true, reverseNativeAccessVerified: reverseReport.items[0].verified,
        reverseNodeImportVerified: true, reverseNodeNfoRefreshStatus: reimportRefresh.status, reverseNodeNfoBytesVerified: true,
        negativeDirectoryVerified: report.items[1].enumeration[0].verified, negativeHttpReadVerified: report.items[1].original.verified, completeLibraryVerified: false });
    } catch (error) {
      operationError = (error as typeof operationError);
    } finally {
      phase('branch-cleanup-start');
      const attempt = async (action: () => unknown) => { try { await action(); } catch (error) { cleanupErrors.push(error!); } };
      await attempt(async () => readback?.close());
      await attempt(async () => reverseReadback?.close());
      await attempt(async () => nativeDatabase?.close());
      await attempt(async () => native?.stop());
      if (reimportRuntime) {
        await attempt(async () => {
          const ownedRuntime = reimportRuntime;
          try { await ownedRuntime!.close(); }
          finally {
            reimportRuntime = null;
            if (reimportDatabaseOwner === 'runtime') {
              reimportDatabase = null; reimportDatabaseOwner = 'closed';
            }
          }
        });
      }
      if (reimportDatabaseOwner === 'branch' && reimportDatabase) {
        await attempt(async () => {
          const ownedDatabase = reimportDatabase;
          try { await ownedDatabase!.close(); }
          finally { reimportDatabase = null; reimportDatabaseOwner = 'closed'; }
        });
      }
      if (runtime) {
        await attempt(async () => {
          const ownedRuntime = runtime;
          try { await ownedRuntime!.close(); }
          finally {
            runtime = null;
            if (databaseOwner === 'runtime') { database = null; databaseOwner = 'closed'; }
          }
        });
      }
      await attempt(async () => registry?.close());
      if (databaseOwner === 'branch' && database) {
        await attempt(async () => {
          const ownedDatabase = database;
          try { await ownedDatabase!.close(); }
          finally { database = null; databaseOwner = 'closed'; }
        });
      }
      if (sqlite) {
        const ownedSqlite = sqlite;
        await attempt(async () => {
          sqlite = null;
          await ownedSqlite.close();
        });
      }
      if (mainSchemaOwned || reimportSchemaOwned) {
        let admin: Client;
        let connected = false;
        await attempt(async () => {
          const { default: pg } = await import('pg');
          admin = new pg.Client({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES });
          await admin.connect(); connected = true;
        });
        if (connected) {
          const ownedSchemas = [
            ...(mainSchemaOwned ? [schema, `${schema}__mm`] : []),
            ...(reimportSchemaOwned ? [reimportSchema, `${reimportSchema}__mm`] : []),
          ];
          for (const name of ownedSchemas) {
            await attempt(async () => admin.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`));
          }
          await attempt(async () => admin.end());
        }
      }
      await attempt(() => writeFile(path.join(root, 'branch-result.json'), json({ storageProtocol, hostPathStyle,
        operationError: (operationError as { stack: unknown })?.stack ?? null, cleanupErrors: cleanupErrors.map(error => failureProperty(error, 'stack') ?? String(error)),
        operationFailure: errorValue(operationError!), cleanupFailures: cleanupErrors.map(error => errorValue(error)),
        runtimeErrors, reimportRuntimeErrors })));
      await attempt(() => writeFile(path.join(root, 'owned-maintenance.json'), json(ownedMaintenance)));
      await attempt(() => writeFile(path.join(root, 'sami-media-consumers.json'), json(samiConsumers)));
      await attempt(() => writeFile(path.join(root, 'sami-fallback-media-consumers.json'), json(samiFallbackConsumers)));
    }
    phase('branch-cleanup-settled');
    if (operationError && cleanupErrors.length) {
      throw new AggregateError([operationError, ...cleanupErrors], `Native ${storageProtocol} branch failed and did not clean up every resource`);
    }
    if (operationError) throw operationError;
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, `Native ${storageProtocol} branch did not clean up every resource`);
  });
  await writeFile(path.join(directory, 'report.json'), json({ reports, mediaBytesIncludedInStatePackage: false,
    nativeFullLibraryScannerRun: false, actualAList: true, actualWebDav: true,
    runtimeDatabase: 'PostgreSQL only; SQLite is used only for Jellyfin import/export exchange',
    protocolSwitch: 'The WebDAV branch uses WebDAV in the PostgreSQL runtime and AList LocalMediaProxy after return to Jellyfin',
    referenceDataOpened: false }));
});

// Release after all test hooks, streams, processes and resource postconditions.
after(async () => { await resourceLease?.release(); });
