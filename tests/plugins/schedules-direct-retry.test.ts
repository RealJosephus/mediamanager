import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createSchedulesDirectProvider } from '../../plugins/schedules-direct/provider.js';
import { MetadataImages } from '../../src/metadata/images.js';
import { artworkSources } from '../helpers/listings-artwork.ts';
import { pluginFixture } from './fixture.ts';

const start = '2025-03-01T12:00:00Z', end = '2025-03-01T13:00:00Z';
const account = { Username: 'user', Password: 'example', ListingsId: 'A' };
const routes: Record<string, unknown> = JSON.parse(await readFile(new URL('./fixtures/schedules-direct/input.json', import.meta.url), 'utf8'));
const routeOf = (url: Parameters<typeof fetch>[0]) => new URL(url instanceof Request ? url.url : url).pathname.slice('/20141201'.length);

test('a canceled status check permits an immediate independent listings refresh', async () => {
  const canceled = new AbortController();
  let checks = 0;
  const provider = createSchedulesDirectProvider({ cachePath: '/unused', now: () => Date.parse(start), fetch: async (url, init) => {
    assert.ok(init?.method);
    const route = routeOf(url);
    if (route === '/status' && ++checks === 1) {
      canceled.abort(new Error('first guide refresh canceled'));
      throw canceled.signal.reason;
    }
    return Response.json(routes[init.method + ' ' + route]);
  } });
  await assert.rejects(provider.getChannels(account, { signal: canceled.signal }), /first guide refresh canceled/);
  const channels = await provider.getChannels(account);
  assert.equal(channels[0].Number, '7');
  assert.equal(checks, 2);
});

test('canceling one caller of a shared status check does not delay it or interrupt another caller', { timeout: 5000 }, async () => {
  const started = Promise.withResolvers<AbortSignal>(), proceed = Promise.withResolvers<void>(), canceled = new AbortController();
  let checks = 0;
  const provider = createSchedulesDirectProvider({ cachePath: '/unused', now: () => Date.parse(start), fetch: async (url, init) => {
    assert.ok(init?.method);
    const route = routeOf(url);
    if (route === '/status') {
      assert.ok(init?.signal);
      checks++; started.resolve(init.signal); await proceed.promise;
    }
    return Response.json(routes[init.method + ' ' + route]);
  } });
  const first = provider.getChannels(account);
  let second;
  try {
    const transport = await started.promise;
    second = provider.getChannels(account, { signal: canceled.signal });
    const reason = new Error('Second caller canceled.');
    let finished = false;
    const outcome = second.catch(error => { finished = true; return error; });
    await setImmediate();
    canceled.abort(reason);
    await setImmediate();
    assert.equal(finished, true);
    assert.equal(await outcome, reason);
    assert.equal(transport.aborted, false);
    proceed.resolve();
    assert.equal((await first)[0].Number, '7');
    assert.equal(checks, 1);
  } finally { proceed.resolve(); await Promise.allSettled([first, second]); }
});

test('artwork leaves the renewed session token out of the guide URL', async () => {
  let tokens = 0, hashes = 0;
  const provider = createSchedulesDirectProvider({ cachePath: '/unused', now: () => Date.parse(start), fetch: async (url, init) => {
    assert.ok(init?.method);
    const route = routeOf(url);
    if (route === '/token') return Response.json({ message: 'OK', token: 'fixture-' + ++tokens });
    if (route === '/schedules/md5' && ++hashes === 1) return Response.json({ code: 1004 }, { status: 403 });
    if (['/schedules','/programs','/metadata/programs/'].includes(route)) assert.equal(new Headers(init?.headers).get('token'), 'fixture-2');
    return Response.json(routes[init.method + ' ' + route]);
  } });
  const listingId = 'c05260e9063a4d5f9a635a350424d161';
  const [program] = await provider.getPrograms({ ...account, Id: listingId }, '21', start, end);
  assert.equal(tokens, 2);
  assert.ok(typeof program.ImageUrl === 'string');
  assert.equal(new URL(program.ImageUrl).searchParams.has('token'), false);
  assert.equal(new URL(program.ImageUrl).hash, '#listing=' + listingId);
  await provider.downloadArtwork(program.ImageUrl, [{ ...account, Id: listingId }], {
    async download(credential) {
      assert.equal(credential, 'fixture-2');
      return { bytes: Buffer.from('PNG'), mimeType: 'image/png', contentLength: 3 };
    },
  });
});

test('artwork authorizes only the download and keeps the configured listing identity', async t => {
  const listingId = 'c05260e9063a4d5f9a635a350424d161';
  const png = await readFile(new URL('../images/fixtures/splashscreen/assets/portrait.png', import.meta.url));
  const requested: URL[] = [];
  const fixture = await pluginFixture(t, { options: { 'schedules-direct': {
    fetch: async (url: string, init: RequestInit) => {
      assert.equal(routeOf(url), '/token');
      assert.equal(JSON.parse(String(init.body)).username, 'user');
      return Response.json({ message: 'OK', token: 'sample-current-token' });
    },
  } } });
  await fixture.host.connect({});
  await fixture.host.install(path.resolve('plugins/schedules-direct'));
  const sources = artworkSources(fixture.host, [
    { ...account, Type: 'SchedulesDirect', Id: '0'.repeat(32), Username: 'other' },
    { ...account, Type: 'SchedulesDirect', Id: listingId },
  ]);
  t.after(() => sources.close());
  const service = new MetadataImages({
    lookup: async () => ['93.184.216.34'],
    resolveArtwork: url => sources.resolveArtwork(url),
    fetch: async url => { requested.push(new URL(url)); return new Response(png, { headers: { 'Content-Type': 'image/png' } }); }
  });
  t.after(() => service.close());
  const address = `https://json.schedulesdirect.org/20141201/image/fixture.png#listing=${listingId}`;
  const legacy = address.replace('#', '?ToKeN=expired&token=old#');
  assert.equal(sources.artworkAddress(legacy), address);
  const result = await service.download(legacy);
  assert.deepEqual(result.bytes, png);
  assert.deepEqual((await service.download(address)).bytes, png);
  assert.equal(requested.length, 1);
  assert.equal(requested[0].searchParams.get('token'), 'sample-current-token');
  assert.equal(requested[0].hash, '');
  assert.equal(requested[0].searchParams.size, 1);
  await service.download(address.replace('json.', 'art.'));
  assert.equal(requested[1].searchParams.size, 0);
  await fixture.host.setEnabled('schedules-direct', false);
  await service.download(legacy);
  assert.equal(requested.length, 3);
  assert.equal(requested[2].searchParams.size, 0);
});
