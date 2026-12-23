import { fixtureValue } from '../helpers/required-fixture.ts';
import type { WritableTestDouble } from '../helpers/test-double.ts';
import { testDouble } from '../helpers/test-double.ts';
import type { NativeItemImage } from '../../src/library/native-item-entity-contracts.js';
import type { MetadataUpdateHost } from '../../src/metadata/update-host.js';

import type { PostgresQueryArguments } from '../../src/database/postgres-contracts.js';

import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { NativeItemCohort } from '../../src/library/native-item-cohort.js';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { LiveTvGuideImages } from '../../src/library/live-tv-guide-images.js';
import { artworkSources } from '../helpers/listings-artwork.ts';
import { pluginFixture } from '../plugins/fixture.ts';
import { createNativeItemCohort } from '../../src/library/native-item-cohort.js';
import { newNativeItemEntity } from '../../src/library/native-item-entity.js';
import { internalImagePath } from '../../src/metadata/image-paths.js';
import { dateTicks, idKey } from '../../src/library/records.js';
import { quoteIdentifier as q } from '../../src/database/model.js';
import { setupChildrenFixture, useIdentityPathReversalControl } from '../metadata/children-fixture.ts';

export const requiredValidationServices = ['postgres', 'dotnet', 'jellyfinDll', 'nativeInstance'];
const enabled = process.env.MEDIAMANAGER_TEST_POSTGRES && process.env.MEDIAMANAGER_JELLYFIN_DLL && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE;
const pgEnabled = Boolean(process.env.MEDIAMANAGER_TEST_POSTGRES);
const hash = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
const type = 'MediaBrowser.Controller.LiveTv.LiveTvProgram';
const rootId = 'a9800000000000000000000000000001', channelId = 'a9800000000000000000000000000002';
const cutoff = '2500-01-03T00:00:00.0000000Z', before = '2500-01-02T23:59:59.9999999Z';
const Id = (index: unknown) => 'a9810000000000000000' + String(index).padStart(12, '0');
const image = (Type: string, Path: string | null) => ({ Type, Path, Width: 9, Height: 7, BlurHash: 'old', DateModified: '2026-01-01T00:00:00.0000000Z' });
const program = <Value>(index: number, images: Value, EndDate: string | null = before) => ({ Id: Id(index), Name: 'Program ' + index, ParentId: channelId, ChannelId: channelId, EndDate, ImageInfos: images });
function samples(origin: string) {
  const url = (name: string) => origin + '/' + name;
  const sdUrl = (name: string) => {
    const target = new URL(url(name));
    target.hostname = 'guide.schedulesdirect.org';
    return target.href;
  };
  return [
    { name: 'strict end date and null end date filter before all images', limits: [false], items: [
      program(1, [image('Primary', url('ignored-equal'))], cutoff), program(2, null, null),
      program(3, [image('Primary', url('included'))], before)] },
    { name: 'identity distinct occurs after date eligibility and preserves first eligible', limits: [false], items: [
      program(4, [image('Primary', url('ignored-future'))], cutoff), program(4, [image('Primary', url('first'))]),
      program(4, [image('Primary', url('ignored-duplicate'))])], repeatSlot: 1 },
    { name: 'SD all predicate excludes empty local SD and mixed local SD', limits: [true], items: [
      program(5, []), program(6, [image('Primary', '/keep/local')]), program(7, [image('Primary', url('ScHeDuLeSdIrEcT-only'))]),
      program(8, [image('Primary', '/keep/local'), image('Thumb', url('schedulesdirect-second'))]),
      program(9, [image('Primary', url('ordinary')), image('Thumb', url('schedulesdirect-mixed'))])] },
    { name: 'daily limit is checked again inside worker', limits: [false, true], items: [program(10, [image('Primary', url('schedulesdirect-late'))])] },
    { name: 'daily limit changes between non-SD and SD image', limits: [false, false, true], items: [
      program(11, [image('Primary', url('normal-first')), image('Thumb', url('schedulesdirect-after-normal'))])] },
    { name: '403 and 404 retry URL alternatives and failures retain images', limits: [false], items: [
      program(12, [image('Primary', url('403') + '|' + url('404') + '|' + url('fallback')), image('Thumb', url('404') + '|' + url('403')),
        image('Logo', url('500') + '|' + url('must-not-retry')), image('Art', url('later-success'))])] },
    { name: 'rate limits and authentication failures stop the current image only', limits: [false], items: [
      program(19, [image('Primary', url('404') + '|' + url('429') + '|' + url('skip-rate-limited')),
        image('Logo', url('401') + '|' + url('skip-unauthorized')), image('Thumb', url('after-rejections'))])] },
    { name: 'Schedules Direct JSON rejection tries the next image URL', limits: [false], items: [
      program(17, [image('Primary', sdUrl('200?sd=5002') + '|' + url('json-fallback'))])] },
    { name: 'exhausted fallback reports the last Schedules Direct status and code', limits: [false], items: [
      program(18, [image('Primary', sdUrl('403?sd=4009') + '|' + sdUrl('404?sd=5000'))])] },
    { name: 'index zero conversion preserves live aliases after independently saved snapshots', limits: [false], items: [
      program(13, [image('Backdrop', url('backdrop-one')), image('Backdrop', url('backdrop-two')), image('Thumb', '/keep/thumbnail')])] },
    { name: 'invalid image collection with irrelevant end date is never observed', limits: [true], items: [program(14, null, cutoff)] },
    { name: 'null image collection fails worker before any conversion', limits: [false], items: [program(15, null)] },
    { name: 'null path fails initial All predicate only when reached', limits: [true], items: [program(16, [image('Primary', null)])] },
  ];
}

async function httpFixture(t: import('node:test').TestContext, hold?: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void>; }) {
  const png = await fs.readFile(new URL('../images/fixtures/http/poster.png', import.meta.url)), requests: Array<string | undefined> = [], responses = new Set();
  const server = createServer(async (request, response) => {
    responses.add(response); response.on('close', () => responses.delete(response)); requests.push(request.url);
    if (hold && request.url === '/held') { hold.entered.resolve(); await hold.release.promise; }
    const uri = new URL(request.url!, 'http://127.0.0.1'), status = /^\/(200|401|403|404|429|500)$/u.exec(uri.pathname)?.[1];
    const sdCode = uri.searchParams.get('sd');
    if (sdCode !== null) {
      response.writeHead(Number(status ?? 200), { 'content-type': 'application/json' });
      response.end(JSON.stringify({ code: Number(sdCode) }));
      return;
    }
    response.writeHead(status ? Number(status) : 200, { 'content-type': 'image/png', 'content-length': status ? 0 : png.length }); response.end(status ? undefined : png);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { hold?.release.resolve(); server.closeAllConnections(); await new Promise<Error | undefined>(resolve => server.close(resolve)); assert.equal(responses.size, 0); });
  return { origin: 'http://127.0.0.1:' + listeningPort(server), requests, png };
}

type GuideOptions = ConstructorParameters<typeof LiveTvGuideImages>[0];
type GuideSample = { items: ReturnType<typeof program<ReturnType<typeof image>[] | null>>[]; repeatSlot?: number; limits: boolean[] };
interface GuideFixtureOptions {
  parallelism?: number;
  limit?: () => unknown;
  onError?: GuideOptions['onError'];
  updates?: (host: MetadataUpdateHost, fixture: Awaited<ReturnType<typeof setupChildrenFixture>>) => GuideOptions['updates'];
  childWorkers?: boolean;
  reportImageFailure?: GuideOptions['reportImageFailure'];
}

async function setup(t: import('node:test').TestContext, sample: GuideSample,
  { parallelism = 1, limit, onError = () => {}, updates: decorateUpdates, childWorkers = false, reportImageFailure }: GuideFixtureOptions = {}) {
  const fixture = await setupChildrenFixture(t, childWorkers ? { max: 1, connectionTimeoutMillis: 5000 } : undefined);
  useIdentityPathReversalControl(fixture);
  await fixture.seed({ target: 'root', items: [{ key: 'root', type: 'Folder', Id: rootId, Name: 'Guide root', Path: null }] });
  const parent = await fixture.library.itemCreation!.getItemById(rootId), channel = newNativeItemEntity('MediaBrowser.Controller.LiveTv.LiveTvChannel');
  Object.assign(channel, { Id: channelId, Name: 'Guide channel', ParentId: rootId, ServiceName: 'Emby' });
  await fixture.library.itemCreation!.createItems([channel], parent, { creationIntent: 'library-save' });
  const items = sample.items.map((value) => Object.assign(newNativeItemEntity(type), structuredClone(value)));
  // Persistence setup stays bounded, independently of the production cohort.
  for (let offset = 0; offset < items.length; offset += 128) {
    const valid = items.slice(offset, offset + 128).filter((item) => Array.isArray(item.ImageInfos) && item.ImageInfos.every((value) => value?.Path != null));
    if (valid.length) await fixture.library.itemCreation!.createItems(valid, channel, { creationIntent: 'library-save' });
  }
  if (sample.repeatSlot != null) items.push(items[sample.repeatSlot]);
  const cohort = await createNativeItemCohort({ linkedChildren: fixture.linkedChildren,
    resolveLiveItem: id => fixture.library.itemCreation!.getCachedItemById(id) });
  for (const [index, item] of items.entries()) await cohort.capture(item, { ordinal: BigInt(index + 1) });
  let calls = 0;
  const updates = decorateUpdates?.(fixture.host.updates, fixture) ?? fixture.host.updates;
  fixture.host.images.allowPrivateAddresses = true;
  const images = fixture.host.images as WritableTestDouble<typeof fixture.host.images>;
  const plugins = await pluginFixture(t);
  await plugins.host.connect({});
  await plugins.host.install(path.resolve('plugins/schedules-direct'));
  const sources = artworkSources(plugins.host, []);
  t.after(() => sources.close());
  images.resolveArtwork = url => sources.resolveArtwork(url);
  images.lookup = async hostname => {
    assert.equal(hostname, 'guide.schedulesdirect.org');
    return ['93.184.216.34'];
  };
  const fetchImage = images.fetch ?? fetch;
  images.fetch = async (value, settings) => {
    const url = new URL(value);
    if (url.hostname !== 'guide.schedulesdirect.org') return fetchImage(value, settings);
    url.hostname = '127.0.0.1';
    return fetch(url, { headers: settings?.headers, signal: settings?.signal });
  };
  const service = new LiveTvGuideImages(testDouble<NonNullable<ConstructorParameters<typeof LiveTvGuideImages>[0]>>({ store: fixture.store, linkedChildren: fixture.linkedChildren, loadContext: fixture.loadContext,
    itemCreation: fixture.library.itemCreation!, updates, images, parallelism, onError, reportImageFailure,
    canDownloadImage: url => !(/schedulesdirect/iu.test(url) && (limit?.() ?? sample.limits[Math.min(calls++, sample.limits.length - 1)])),
    runWorker: operation => {
      const work = () => fixture.loadContext.withDetachedScope(operation);
      return childWorkers ? fixture.store.runChild(work) : fixture.store.runDetached(work);
    } }));
  const closeHost = fixture.host.close.bind(fixture.host);
  fixture.host.close = async () => { await service.close(); await cohort.release(); await closeHost(); };
  t.after(async () => { await service.close(); await cohort.release(); });
  return { ...fixture, service, cohort, items, calls: () => calls };
}

function projectImages(values: readonly (Pick<NativeItemImage, 'Path' | 'Type' | 'Width' | 'Height' | 'BlurHash'> | null)[] | null | undefined) {
  return values?.map((value) => value == null ? null : { Path: value.Path == null || /^http/i.test(value.Path) || value.Path.startsWith('/keep/') ? value.Path : '$LOCAL/' + value.Type,
    Type: value.Type, Width: value.Width ?? 0, Height: value.Height ?? 0, BlurHash: value.BlurHash ?? null }) ?? null;
}
async function projectItems(cohort: NativeItemCohort) {
  const items: Array<{ Id: string; Images: ReturnType<typeof projectImages>; aliases: null | number[] }> = [];
  for (let after = 0n; ;) {
    const page = await cohort.page({ after, limit: 128 });
    try {
      if (!page.entries.length) break;
      for (const { item } of page.entries) items.push({ Id: idKey(item.Id), Images: projectImages(item.ImageInfos),
        aliases: item.ImageInfos?.map(value => item.ImageInfos!.indexOf(value)) ?? null });
      after = page.entries.at(-1)!.Ordinal;
    } finally { await page.release(); }
  }
  return items;
}
function imageValues(observation: { values?: { items: unknown[] } ; name?: string; error?: boolean; requests?: Array<undefined | string>; updates?: unknown; limits?: number; failureReports?: unknown; initialized?: unknown; errors?: Array<{ name: unknown; message: unknown; code: unknown; status: unknown; }>; items?: unknown }) {
  const { errors: _diagnosticErrors, initialized: _initialized, ...values } = observation;
  return { ...values, items: ((fixtureValue(values, "items") as unknown[]) as Array<{ aliases?: unknown; originals?: unknown }>).map(({ aliases: _aliases, originals: _originals, ...item }) => item) };
}
async function assertReleased(fixture: { database: { client: { query: (arg: string) => PromiseLike<{ rows: unknown }> | { rows: unknown } } }; linkedChildren: { schemaName: unknown } }) {
  const result = await fixture.database.client.query(`SELECT (SELECT count(*) FROM ${q(fixture.linkedChildren.schemaName)}.item_states) AS states,
    (SELECT count(*) FROM ${q(fixture.linkedChildren.schemaName)}.item_cohorts) AS views`);
  assert.equal(BigInt(((fixtureValue(result.rows, 0) as Record<string, unknown>).states as Parameters<typeof BigInt>[0])), 0n); assert.equal(BigInt(((fixtureValue(result.rows, 0) as Record<string, unknown>).views as Parameters<typeof BigInt>[0])), 0n);
}

test('guide precache matches actual native private predicates and ConvertImageToLocal with real HTTP, mapped writes and PostgreSQL updates', { skip: !enabled, timeout: 300000 }, async t => {
  const http = await httpFixture(t), input = { maxCacheDate: cutoff, cases: samples(http.origin) }, bytes = Buffer.from(JSON.stringify(input));
  const output = path.join(validationOutputRoot(), 'live-tv-guide-images-' + randomUUID()); await fs.mkdir(output);
  const inputFile = path.join(output, 'input.json'); await fs.writeFile(inputFile, bytes, { flag: 'wx' });
  const initialReport = { comparisons: [] as Array<{ expected: ReturnType<typeof imageValues>; actual: ReturnType<typeof imageValues>; raw: { actual: unknown; native: unknown }; errorDiagnostics: { native: { error: unknown; errors: unknown }; node: { error: { name: unknown; message: unknown; code: unknown; status: unknown; } | null; errors: unknown[]; } } }> };
  const report: typeof initialReport & {
    sourceBindings?: Array<{ path: string; sha256: string; }>;
    oracleWorker?: { messages: number; exitCode: number | undefined; threadExited: boolean; };
    inputSha256?: ReturnType<typeof hash>;
    nativeOutputSha256?: ReturnType<typeof hash>;
    nativeInitialized?: Array<{ name: string; items: unknown }>;
  } = initialReport; let failure;
  try {
    const current = await currentNativeReference();
    t.after(() => current.finish());
    report.sourceBindings = await current.sourceBindings(['src/Jellyfin.LiveTv/Guide/GuideManager.cs', 'Emby.Server.Implementations/Library/LibraryManager.cs',
      'MediaBrowser.Controller/Entities/BaseItem.cs', 'MediaBrowser.Controller/Entities/ItemImageInfo.cs', 'MediaBrowser.Controller/LiveTv/LiveTvProgram.cs',
      'MediaBrowser.Controller/LiveTv/LiveTvChannel.cs', 'MediaBrowser.Providers/Manager/ImageSaver.cs', 'MediaBrowser.Providers/Manager/ProviderManager.cs',
      'MediaBrowser.Controller/Providers/IProviderManager.cs', 'MediaBrowser.Common/Net/HttpResponseBodyException.cs']);
    // recordOracle uses spawnSync. Keep this thread serving the actual native
    // HttpClient while a separately owned worker records the native process.
    const worker = new Worker(new URL('./fixtures/live-tv-guide-images/oracle-worker.mts', import.meta.url), {
      workerData: { project: 'tests/library/fixtures/live-tv-guide-images/Oracle.csproj', output: path.join(output, 'native'), args: [inputFile, '{output}/native.json'] },
      trackUnmanagedFds: true,
    });
    t.after(async () => { if (worker.threadId !== -1) await worker.terminate(); });
    let workerMessages = 0, workerExitCode: number | undefined;
    const receipt = await new Promise<{ passed?: boolean; }>((resolve, reject) => {
      let result: { ok: unknown; error: { message?: string }; record: { passed?: boolean } }, workerError: unknown;
      worker.on('message', message => { workerMessages++; result = message; });
      worker.once('error', error => { workerError = error; });
      worker.once('exit', code => {
        workerExitCode = code;
        if (workerError) { reject(workerError); return; }
        if (code !== 0 || workerMessages !== 1 || typeof result?.ok !== 'boolean') { reject(new Error('The guide image oracle worker exited without one valid result.')); return; }
        if (!result.ok) { reject(Object.assign(new Error(result.error?.message ?? 'Guide image oracle worker failed.'), result.error)); return; }
        if (result.record?.passed !== true) { reject(new Error('Guide image oracle worker returned no passing receipt.')); return; }
        resolve(result.record);
      });
    });
    report.oracleWorker = { messages: workerMessages, exitCode: workerExitCode, threadExited: worker.threadId === -1 };
    assert.deepEqual(report.oracleWorker, { messages: 1, exitCode: 0, threadExited: true });
    const nativeBytes = await fs.readFile(path.join(output, 'native/native.json')), native = JSON.parse(nativeBytes.toString('utf8'));
    assert.ok(receipt.passed && native.actualPrivatePreCacheImages && native.actualConvertImageToLocal && native.actualLoopbackHttp);
    assert.ok(native.controlledProviderImageWriter && native.controlledRepositorySave && native.controlledSdLimit);
    assert.equal(native.databaseOwnersOpened, false); assert.equal(native.executorsStarted, false); assert.equal(native.selectedParallelism, 1);
    assert.ok(native.nativeParallelism > 0 && native.nativeParallelism <= 10); assert.equal(native.inputSha256, hash(bytes));
    for (const assembly of native.assemblies) assert.equal(hash(await fs.readFile(assembly.filename)), assembly.sha256);
    report.inputSha256 = hash(bytes); report.nativeOutputSha256 = hash(nativeBytes);
    for (const [Type, expected] of [['LiveTvProgram', native.programMetadataPath], ['LiveTvChannel', native.channelMetadataPath]] satisfies [unknown, unknown][]) {
      assert.equal(internalImagePath({ Type, Id: rootId }, '/METADATA'), expected);
      assert.equal(internalImagePath({ Type, Id: rootId }, 'C:\\METADATA').replaceAll('\\', '/'), 'C:' + expected);
    }
    for (const sample of input.cases) await t.test(sample.name, async t => {
      const expected = structuredClone(native.results.find((value: { name: string }) => value.name === sample.name));
      const initialized = [...sample.items]; if (sample.repeatSlot != null) initialized.push(sample.items[sample.repeatSlot]);
      assert.deepEqual(expected.initialized, initialized.map(item => ({ Id: idKey(item.Id), EndDateTicks: item.EndDate == null ? null : String(dateTicks(item.EndDate)), ImageCount: item.ImageInfos?.length ?? null })), 'The actual native items must retain every supplied typed repository field before PreCache runs.');
      report.nativeInitialized ??= []; report.nativeInitialized.push({ name: sample.name, items: expected.initialized }); delete expected.initialized;
      const errors: Array<{ name: unknown; message: unknown; code: unknown; status: unknown }> = [] as { name: unknown; message: unknown; code: unknown; status: unknown; }[], updates: Array<{ Id: string; Images: ReturnType<typeof projectImages> }> = [] as Array<{ Id: string; Images: ReturnType<typeof projectImages>; }>; http.requests.length = 0;
      const failureReports: Array<{ url: string; status: unknown; sdCode: unknown }> = [];
      const fixture = await setup(t, sample, {
        reportImageFailure(url, error) {
          failureReports.push({ url, status: failureProperty(error, 'status') ?? null, sdCode: failureProperty(error, 'sdCode') ?? null });
          return false;
        },
        onError: error => errors.push({ name: failureProperty(error, 'name'), message: failureProperty(error, 'message'),
          code: failureProperty(error, 'code'), status: failureProperty(error, 'status') }),
        updates: host => ({ async update(loaded, result, reason) {
          await host.update(loaded, result, reason); updates.push({ Id: idKey(result.Item.Id), Images: projectImages(result.Item.ImageInfos) });
        } }) });
      let error: { name: unknown; message: unknown; code: unknown; status: unknown; } | null = null;
      try { await fixture.service.preCache(fixture.cohort, cutoff); } catch (caught) { error = { name: failureProperty(caught, 'name'), message: failureProperty(caught, 'message'), code: failureProperty(caught, 'code'), status: failureProperty(caught, 'status') }; }
      const actual = { name: sample.name, error: error != null, requests: [...http.requests], updates, limits: fixture.calls(), errors, failureReports, items: await projectItems(fixture.cohort) };
      const actualValues = imageValues(actual), comparable = imageValues({ ...expected, error: expected.error != null });
      report.comparisons.push({ expected: comparable, actual: actualValues, raw: { actual, native: expected },
        errorDiagnostics: { native: { error: expected.error, errors: expected.errors }, node: { error, errors } } });
      assert.deepEqual(actualValues, comparable, sample.name);
      for (const item of actual.items) if (item.Images?.some((value) => value?.Path?.startsWith('$LOCAL'))) {
        const loaded = await fixture.loadContext(item.Id);
        try {
          assert.equal(loaded.parent!.Type, 'LiveTvChannel');
          for (const value of loaded.context.images.filter((value) => !/^http/i.test(value.Path!) && !value.Path!.startsWith('/keep/'))) {
            assert.ok(value.Path!.replaceAll('\\', '/').includes('/metadata/livetv/' + idKey(item.Id) + '/'));
            assert.deepEqual(await loaded.imageAssets.read(value.Path!), http.png);
          }
          const row = (await fixture.database.rows('BaseItems', { where: { Id: item.Id } }))[0]; assert.ok(dateTicks(row.DateLastSaved) > 0n);
        } finally { await loaded.dispose(); }
      }
      if (sample.name.startsWith('index zero')) {
        const stored = await fixture.loadContext(sample.items[0].Id);
        try { assert.equal(stored.context.images.filter((value) => value.Type === 'Backdrop' && /^http/i.test(value.Path!)).length, 1, 'Last outer alias assignment follows the independent repository save.'); }
        finally { await stored.dispose(); }
      }
      await fixture.service.close(); await fixture.cohort.release(); await assertReleased(fixture);
    });
  } catch (error) { failure = error; }
  finally { await fs.writeFile(path.join(output, 'comparison.json'), JSON.stringify({ ...report, passed: !failure, phaseAcceptance: false, releaseAcceptance: false, error: failureProperty(failure, 'stack') }, null, 2) + '\n'); }
  if (failure) throw failure;
});

test('guide image SQL selection and identity dedup remain bounded beyond 128 programs', { skip: !pgEnabled, timeout: 240000 }, async t => {
  const http = await httpFixture(t), sample = { limits: [false], items: Array.from({ length: 131 }, (_, index) => program(100 + index, [image('Primary', http.origin + '/program-' + index)])), repeatSlot: 0 };
  const fixture = await setup(t, sample, { parallelism: 3 }), pages: Array<number> = [];
  fixture.database.queryHook = async <Row extends object>(...args: PostgresQueryArguments) => {
    const result = await fixture.database.client.query<Row>(...args), sql = typeof args[0] === 'string' ? args[0] : args[0].text;
    if (sql.includes('guide-image-slot-page')) { assert.ok(result.rows.length <= 128); pages.push(result.rows.length); }
    return result;
  };
  t.after(() => { fixture.database.queryHook = null; });
  await fixture.service.preCache(fixture.cohort, new Date(cutoff)); fixture.database.queryHook = null;
  assert.equal(http.requests.length, 131); assert.equal(new Set(http.requests).size, 131); assert.ok(pages.length > 1);
  const count = await fixture.database.client.query('SELECT count(*) AS count FROM "BaseItemImageInfos"'); assert.equal(BigInt((count.rows[0].count as Parameters<typeof BigInt>[0])), 131n);
  await fixture.service.close(); await fixture.cohort.release(); await assertReleased(fixture);
});

test('guide image close cancels foreach admission while a running HTTP conversion commits before dependencies close', { skip: !pgEnabled, timeout: 30000 }, async t => {
  const hold = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }, http = await httpFixture(t, hold);
  const fixture = await setup(t, { limits: [false], items: [program(500, [image('Primary', http.origin + '/held'), image('Thumb', http.origin + '/must-not-start')])] });
  const pending = fixture.service.preCache(fixture.cohort, cutoff); t.after(() => { hold.release.resolve(); return Promise.allSettled([pending]); });
  await hold.entered.promise; let drained = false; const closing = fixture.service.close().then(() => { drained = true; });
  await assert.rejects(fixture.service.preCache(fixture.cohort, cutoff), { status: 503 });
  await new Promise<void>(resolve => setImmediate(resolve)); assert.equal(drained, false);
  hold.release.resolve(); await pending; await closing; assert.equal(drained, true); assert.deepEqual(http.requests, ['/held']);
  const images = await fixture.database.rows('BaseItemImageInfos', { where: { ItemId: Id(500) } });
  assert.equal(images.filter(value => !/^http/i.test((value.Path as string))).length, 1); assert.equal(images.filter(value => /^http/i.test((value.Path as string))).length, 1);
  await fixture.cohort.release(); await assertReleased(fixture);
});

test('guide image workers can persist while the refresh holds its only ordinary connection', { skip: !pgEnabled, timeout: 30000 }, async t => {
  const http = await httpFixture(t), errors: unknown[] = [];
  const fixture = await setup(t, { limits: [false], items: [
    program(601, [image('Primary', http.origin + '/one')]),
    program(602, [image('Primary', http.origin + '/two')]),
  ] }, { childWorkers: true, parallelism: 2, onError: (error: unknown) => errors.push(error) });
  await fixture.store.run(() => fixture.service.preCache(fixture.cohort, cutoff));
  assert.deepEqual(http.requests.sort(), ['/one', '/two']);
  const images = await fixture.database.rows('BaseItemImageInfos');
  assert.equal(images.length, 2);
  assert.ok(images.every(value => !/^http/iu.test((value.Path as string))));
  assert.deepEqual(errors, []);
  await fixture.service.close(); await fixture.cohort.release(); await assertReleased(fixture);
});

test('guide image SQL persistence failure is logged per image after real download and mapped write, without deleting the remote', { skip: !pgEnabled, timeout: 30000 }, async t => {
  const http = await httpFixture(t), errors: unknown[] = [];
  const fixture = await setup(t, { limits: [false], items: [program(600, [image('Primary', http.origin + '/failure')])] }, { onError: error => errors.push(error) });
  await fixture.database.client.query(`ALTER TABLE "BaseItems" ADD CONSTRAINT guide_image_failure CHECK ("DateLastSaved"<'2000-01-01') NOT VALID`);
  await fixture.service.preCache(fixture.cohort, cutoff); assert.ok(errors.some(error => failureProperty(error, 'code') === '23514'));
  const loaded = await fixture.loadContext(Id(600));
  try {
    const local = path.join(internalImagePath(loaded.item, loaded.metadataPath), 'poster.png'); assert.deepEqual(await loaded.imageAssets.read(local), http.png);
    assert.equal(loaded.context.images[0].Path, http.origin + '/failure');
  } finally { await loaded.dispose(); }
  assert.deepEqual(http.requests, ['/failure']); await fixture.service.close(); await fixture.cohort.release(); await assertReleased(fixture);
});
