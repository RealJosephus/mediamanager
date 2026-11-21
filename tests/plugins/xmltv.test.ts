import { observationVariants } from '../helpers/observation-variants.ts';
import { fixtureField, fixtureValue } from '../helpers/required-fixture.ts';
import type { Work } from '../../src/library/live-tv-sources-service.js';

import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { PluginHost } from '../../src/plugins/host.js';
import { createConfiguredStorage } from '../../src/storage-bootstrap.js';
import { LiveTvSourcesService } from '../../src/library/live-tv-sources-service.js';
import { createXmlTvListingsProvider } from '../../plugins/xmltv/provider.js';
import { assertValidationOutputChild, validationOutputRoot } from '../../tools/validation/paths.ts';

const turn = () => new Promise<void>(resolve => setImmediate(resolve));
const errorDiagnostic = (error: unknown) => ({ name: failureProperty(error, 'name'), code: failureProperty(error, 'code'),
  message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') });
const xml = Buffer.from('<tv><channel id="c1"><display-name lang="en">English</display-name>\n'
  + '<display-name lang="fr">Français</display-name><icon src="https://example.invalid/channel.png"/></channel></tv>');
async function ownedRoot(t: import('node:test').TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xmltv-plugin-'));
  t.after(async () => {
    const resolved = path.resolve(root);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir())); assert.match(path.basename(resolved), /^xmltv-plugin-/u);
    await fs.rm(resolved, { recursive: true, force: true });
  });
  return root;
}

async function interruptedHttpDownload(t: import('node:test').TestContext, mode: string) {
  const root = await ownedRoot(t), cachePath = path.join(root, 'cache');
  const admitted = Promise.withResolvers<void>(), bodyClosed = Promise.withResolvers<void>();
  const caller = new AbortController(), reason = Object.assign(new Error('The caller stopped the XMLTV download.'), { code: 'caller-stop' });
  const diagnostics: Array<{ name: unknown; code: unknown; message: unknown; stack: unknown; }> = [] as { name: unknown; code: unknown; message: unknown; stack: unknown; }[];
  let requests = 0, opened = 0, closed = 0, observedSignal, rejectedError, listenerClosed = false, providerClosed = false, serverClosing;
  const server = createServer((_request, response) => {
    requests++;
    response.writeHead(200, { 'Content-Type': 'application/xml' });
    if (requests === 1) { response.once('close', () => bodyClosed.resolve()); response.write(xml.subarray(0, 5)); }
    else response.end(xml);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const closeServer = () => serverClosing ??= new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  const provider = createXmlTvListingsProvider({ cachePath, downloadTimeoutMs: mode === 'deadline' ? 1000 : 30000,
    fetch: (url, options) => { observedSignal = options!.signal; return fetch(url, options); },
    logger: { error: (error: { name: unknown; code: unknown; message: unknown; stack: unknown; }) => diagnostics.push(errorDiagnostic(error)) },
    fileSystem: { ...fs, async open(...args) {
      const handle = await fs.open(...args); opened++;
      return { async writeFile(bytes) { await handle.writeFile(bytes); admitted.resolve(); },
        async close() { await handle.close(); closed++; } };
    } } });
  const info = { Id: 'download', Path: `http://127.0.0.1:${listeningPort(server)}/feed.xml` };
  const pending = provider.getLineups(info, '', '', { signal: caller.signal });
  const rejected = assert.rejects(pending, error => {
    rejectedError = error;
    if (mode === 'caller') { assert.equal(failureProperty(error, 'message'), reason.message); assert.equal(failureProperty(error, 'code'), reason.code); }
    else assert.equal(failureProperty(error, 'code'), 'ETIMEDOUT');
    return true;
  });
  void rejected.catch(() => {});
  try {
    await Promise.race([admitted.promise, pending.then(() => { throw new Error('The download completed before its held file write.'); })]);
    if (mode === 'caller') caller.abort(reason);
    await rejected; await bodyClosed.promise;
    const interruptedSignal = observedSignal;
    assert.equal(observedSignal!.aborted, true);
    assert.equal(caller.signal.aborted, mode === 'caller');
    if (mode === 'caller') { assert.equal(observedSignal!.reason.message, reason.message); assert.equal(observedSignal!.reason.code, reason.code); }
    assert.equal(opened, 1); assert.equal(closed, opened); assert.deepEqual(await fs.readdir(cachePath), []);
    if (mode === 'deadline') {
      await assert.rejects(provider.getLineups(info, '', ''), { code: 'download-backoff' });
      assert.equal(requests, 1);
      await provider.validate(info, true, true);
    }
    assert.deepEqual(await provider.getLineups(info, '', ''), [{ Id: 'c1', Name: 'English' }]);
    assert.equal(requests, 2); assert.equal(closed, opened);
    assert.deepEqual(await fs.readFile(path.join(cachePath, 'download.xml')), xml);
    assert.deepEqual(await fs.readdir(cachePath), ['download.xml']);
    await provider.close(); providerClosed = true;
    await assert.rejects(provider.getLineups(info, '', ''), { status: 503 });
    await closeServer(); listenerClosed = true;
    t.diagnostic(JSON.stringify({ mode, failure: errorDiagnostic(rejectedError!),
      callerCancelled: caller.signal.aborted, downloadSignal: { aborted: fixtureValue(interruptedSignal, "aborted"), reason: errorDiagnostic((fixtureValue(interruptedSignal, "reason") as { name: unknown; code: unknown; message: unknown; stack: unknown; })) },
      httpBodyClosed: true, fileOwnersClosed: closed === opened, providerClosed, listenerClosed,
      requests, diagnostics, elapsedNativeFifteenMinuteTimeoutClaimed: false }));
  } finally {
    caller.abort(reason);
    await Promise.allSettled([pending, rejected, provider.close()]);
    if (!listenerClosed) { server.closeAllConnections(); await Promise.allSettled([closeServer()]); }
  }
}

test('caller cancellation removes a real XMLTV HTTP prefix, drains its body and retries without failure backoff', { timeout: 30000 },
  t => interruptedHttpDownload(t, 'caller'));

test('a real XMLTV download deadline drains its body and file before backoff and validation retry', { timeout: 30000 },
  t => interruptedHttpDownload(t, 'deadline'));

test('XMLTV rejects a cold maintenance response and replaces a bad cache left by an older version', { timeout: 30000 }, async t => {
  const root = await ownedRoot(t), cachePath = path.join(root, 'cache');
  const maintenance = '<html><body>Scheduled maintenance</body></html>';
  let body: string | Buffer<ArrayBuffer> = maintenance, requests = 0;
  const server = createServer((_request, response) => { requests++; response.end(body); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const info = { Id: 'guide', Path: `http://127.0.0.1:${listeningPort(server)}/guide.xml` };
  const provider = createXmlTvListingsProvider({ cachePath });
  t.after(async () => { await provider.close(); await new Promise<Error | undefined>(resolve => server.close(resolve)); });

  await assert.rejects(provider.getChannels(info), { code: 'invalid-xmltv-document' });
  assert.deepEqual(await fs.readdir(cachePath), []);
  body = xml;
  assert.deepEqual((await provider.getChannels(info)).map(channel => channel.Id), ['c1']);
  assert.deepEqual(await fs.readFile(path.join(cachePath, 'guide.xml')), xml);
  assert.equal(requests, 2);

  await fs.writeFile(path.join(cachePath, 'legacy.xml'), maintenance);
  assert.deepEqual((await provider.getChannels({ ...info, Id: 'legacy' })).map(channel => channel.Id), ['c1']);
  assert.deepEqual(await fs.readFile(path.join(cachePath, 'legacy.xml')), xml);
  assert.deepEqual((await fs.readdir(cachePath)).sort(), ['guide.xml', 'legacy.xml']);
  assert.equal(requests, 3);
});

test('an XMLTV gzip refresh preserves the previous cache until the gzip and XML validate', { timeout: 30000 }, async t => {
  const root = await ownedRoot(t), cachePath = path.join(root, 'cache'), filename = path.join(cachePath, 'guide.xml');
  const updated = Buffer.from(xml.toString().replace('English', 'Updated').replace('</tv>', '<!--' + 'a'.repeat(70000) + '--></tv>'));
  const compressed = gzipSync(updated);
  let body = gzipSync(xml), clock = Date.now(), writes = 0;
  const server = createServer((_request, response) => response.end(body));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const info = { Id: 'guide', Path: `http://127.0.0.1:${listeningPort(server)}/guide.xml.gz` };
  const errors: Array<{ code: unknown }> = [] as { code: unknown; }[];
  const provider = createXmlTvListingsProvider({ cachePath, now: () => clock, logger: { error: (error: { code: unknown; }) => errors.push(error) },
    fileSystem: { ...fs, async open(...args) {
      const handle = await fs.open(...args);
      return { writeFile: async bytes => { await handle.writeFile(bytes); writes += bytes.length; }, close: () => handle.close() };
    } } });
  t.after(async () => { await provider.close(); await new Promise<Error | undefined>(resolve => server.close(resolve)); });
  const names = async () => (await provider.getChannels(info)).map(channel => channel.Name);
  assert.deepEqual(await names(), ['English']);
  clock += 7200000;
  body = compressed.subarray(0, -8);
  writes = 0;
  assert.deepEqual(await names(), ['English']);
  assert.ok(writes > 0);
  assert.equal(errors.at(-1)!.code, 'Z_BUF_ERROR');
  assert.deepEqual(await fs.readFile(filename), xml);
  assert.deepEqual(await fs.readdir(cachePath), ['guide.xml']);

  for (const invalid of ['<tv><channel', '<html>Service unavailable</html>']) {
    await provider.validate(info, false, false);
    body = gzipSync(invalid);
    assert.deepEqual(await names(), ['English']);
    assert.deepEqual(await fs.readFile(filename), xml);
  }
  await provider.validate(info, false, false);
  body = compressed;
  assert.deepEqual(await names(), ['Updated']);
  assert.deepEqual(await fs.readFile(filename), updated);
});

test('XMLTV reads one version for 24 channels and releases a canceled index read', { timeout: 30000 }, async t => {
  const root = await ownedRoot(t), filename = path.join(root, 'indexed.xml'), replacement = path.join(root, 'replacement.xml');
  const channels = Array.from({ length: 24 }, (_, index) => 'c' + index);
  const guide = (label: string) => '<tv>' + channels.map(channel => `<channel id="${channel}"><display-name>${channel}</display-name></channel>`
    + Array.from({ length: 20 }, (_, slot) => `<programme channel="${channel}" start="20261121${String(slot).padStart(2, '0')}0000"`
      + ` stop="20261121${String(slot + 1).padStart(2, '0')}0000"><title lang="en">${label} ${slot}</title><title lang="fr">FR ${slot}</title></programme>`).join('')
  ).join('') + '</tv>';
  await fs.writeFile(filename, guide('Old'));
  const reads: string[] = [], entered = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let hold = false;
  const provider = createXmlTvListingsProvider({ cachePath: root, fileSystem: { ...fs, async readFile(file, options) {
    reads.push(file);
    if (hold) {
      const { signal } = options;
      try {
        await new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          entered.resolve();
        });
      } finally { aborted.resolve(); await release.promise; }
    }
    return fs.readFile(file, options);
  } } });
  const info = { Id: 'indexed', Path: '/unused.xml' };
  const programs = (channel: string, preferred: string, signal?: AbortSignal) => provider.getPrograms({ ...info, PreferredLanguage: preferred }, channel,
    '2026-11-21T10:30:00Z', '2026-11-21T12:00:00Z', { signal });
  try {
    const results = await Promise.all(channels.map(channel => programs(channel.toUpperCase(), 'en')));
    for (const result of results) assert.deepEqual(result.map(program => program.Name), ['Old 10', 'Old 11']);
    assert.equal((await provider.getChannels(info)).length, 24);
    assert.deepEqual((await programs('c0', 'fr')).map(program => program.Name), ['FR 10', 'FR 11']);
    assert.deepEqual(reads, [filename]);

    const { mtime } = await fs.stat(filename);
    await fs.writeFile(replacement, guide('New'));
    await fs.utimes(replacement, mtime, mtime);
    await fs.rename(replacement, filename);
    assert.deepEqual((await programs('c0', 'en')).map(program => program.Name), ['New 10', 'New 11']);
    assert.deepEqual(reads, [filename, filename]);

    await fs.writeFile(filename, guide('Newer'));
    hold = true;
    const caller = new AbortController();
    const rejected = assert.rejects(programs('c0', 'en', caller.signal), { name: 'AbortError' });
    await entered.promise;
    caller.abort();
    await Promise.all([rejected, aborted.promise]);
    let closed = false;
    const closing = provider.close().then(() => { closed = true; });
    await turn();
    assert.equal(closed, false);
    release.resolve();
    await closing;
    await assert.rejects(programs('c0', 'en'), { status: 503 });
  } finally { release.resolve(); await provider.close(); }
});

test('installed and official XMLTV packages use ordinary listings activation and mapped local sources', { timeout: 30000 }, async t => {
  for (const preinstalled of [false, true]) {
    const root = await ownedRoot(t), cachePath = path.join(root, 'cache');
    let official: boolean | string = false;
    if (preinstalled) {
      official = path.join(root, 'official'); await fs.mkdir(official);
      await fs.cp(path.resolve('plugins/xmltv'), path.join(official, 'xmltv'), { recursive: true });
    }
    let currentCachePath = cachePath, explicitCachePath: ReturnType<typeof path.join>;
    const host = await PluginHost.open({ directory: path.join(root, 'host'), get cachePath() { return currentCachePath; }, preinstalled: official,
      options: { xmltv: { get cachePath() { return explicitCachePath; } } } });
    let storage;
    try {
      await host.install(path.resolve('plugins/local'));
      if (!preinstalled) await host.install(path.resolve('plugins/xmltv'));
      assert.equal(host.get('xmltv').status, 'active');
      storage = await createConfiguredStorage(undefined, { plugins: host });
      const sourceRoot = path.join(root, 'mapped'); await fs.mkdir(sourceRoot);
      const filename = path.join(sourceRoot, 'guide.xml'), outside = path.join(root, 'unmapped.xml');
      await fs.writeFile(filename, xml); await fs.writeFile(outside, xml);
      await storage.configure({ instances: [{ id: 'source', type: 'local', config: { root: sourceRoot } }],
        mounts: [{ path: '/source', instanceId: 'source', root: '/', capabilities: {} }],
        prefixes: [{ identityRoot: sourceRoot, accessRoot: '/source', style: process.platform === 'win32' ? 'windows' : 'posix',
          caseSensitive: process.platform !== 'win32', purpose: 'metadata', returnAccess: 'The controlled XMLTV input has an explicit metadata storage mapping.' }] });
      const configuration = { PreferredMetadataLanguage: 'fr' };
      await host.connect({ metadataVfs: storage.metadataVfs, metadataIdentityMap: storage.metadataIdentityMap, configuration });
      const [provider] = host.entries('listings');
      assert.equal(provider.type, 'xmltv'); assert.equal(provider.name, 'XmlTV');
      assert.equal(fixtureField(provider, 'cachePath'), path.join(cachePath, 'xmltv'));
      const info = { Id: 'legal-non-guid-id', Path: filename, PreferredLanguage: '　' };
      await provider.validate(info, true, true);
      assert.deepEqual(await provider.getLineups(info, 'ignored', 'ignored'), [{ Id: 'c1', Name: 'Français' }]);
      configuration.PreferredMetadataLanguage = 'en';
      assert.deepEqual(await provider.getLineups(info, '', ''), [{ Id: 'c1', Name: 'English' }]);
      assert.deepEqual(await fs.readFile(path.join(cachePath, 'xmltv/legal-non-guid-id.xml')), xml);
      await assert.rejects(Promise.resolve(Reflect.apply(provider.getLineups, provider, [{ Id: 'unmapped', Path: outside }, '', ''])), (error: { code: string }) => error.code === 'not-found');
      await assert.rejects(Reflect.apply(provider.validate, provider, [{ Id: 'unmapped', Path: outside }, true, true]), { code: 'ENOENT' });
      await assert.rejects(host.configure('xmltv', { Path: filename }), /each native listings provider configuration/u);
      currentCachePath = path.join(root, 'next-cache');
      assert.equal(fixtureField(provider, 'cachePath'), path.join(currentCachePath, 'xmltv'));
      assert.deepEqual(await provider.getLineups(info, '', ''), [{ Id: 'c1', Name: 'English' }]);
      assert.deepEqual(await fs.readFile(path.join(currentCachePath, 'xmltv', 'legal-non-guid-id.xml')), xml);
      explicitCachePath = path.join(root, 'explicit-xmltv-cache');
      currentCachePath = path.join(root, 'later-server-cache');
      assert.equal(fixtureField(provider, 'cachePath'), explicitCachePath);
      assert.deepEqual(await provider.getLineups(info, '', ''), [{ Id: 'c1', Name: 'English' }]);
      assert.deepEqual(await fs.readFile(path.join(explicitCachePath, 'legal-non-guid-id.xml')), xml);
      await provider.invalidateCache!(info.Id);
      assert.deepEqual(await fs.readdir(explicitCachePath), []);
      await assert.rejects(fs.stat(currentCachePath), { code: 'ENOENT' });
      assert.deepEqual(await fs.readdir(path.join(root, 'host', 'cache', 'xmltv')), []);
      await host.setEnabled('xmltv', false);
      assert.throws(() => provider.getLineups(info, '', ''), { status: 503 });
      assert.deepEqual(await fs.readdir(path.join(cachePath, 'xmltv')), ['legal-non-guid-id.xml']);
    } finally { try { await host.close(); } finally { await storage?.close(); } }
  }
});

test('updating or deleting an XMLTV listing invalidates its custom ID at the active provider cache root', { timeout: 10000 }, async t => {
  const root = await ownedRoot(t), cachePath = path.join(root, 'plugin-cache');
  const original = { Type: 'xmltv', Id: 'Guide-North', Path: 'https://guide.invalid/old' };
  const next = { ...original, Path: 'https://guide.invalid/new' };
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), saved = Promise.withResolvers<void>();
  const provider = createXmlTvListingsProvider({ cachePath, async fetch(url) {
    if (url === original.Path) { entered.resolve(); await release.promise; }
    return new Response(xml.toString().replace('English', url === original.Path ? 'Old guide' : 'New guide'));
  } });
  const configuration = { ListingProviders: [original] }, refreshed: string[] = [];
  const access = () => ({ async getConfiguration() { return configuration; }, async saveConfiguration() { saved.resolve(); }, release() {} });
  const sources = new LiveTvSourcesService({ liveTv: { admitRead: access, admitMutation: access },
    plugins: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LiveTvSourcesService>[0]>["plugins"]>>({ entries: () => [provider] }), fileSystem: fs, cachePath: path.join(root, 'server-cache'),
    async refreshGuide() {
      for (const info of configuration.ListingProviders) refreshed.push((await provider.getChannels(info))[0].Name);
    } });
  try {
    const reading = provider.getChannels(original);
    await entered.promise;
    const updating = sources.saveListingProvider(next);
    await saved.promise;
    // Let the old read finish publishing after the settings have changed.
    release.resolve();
    assert.equal((await reading)[0].Name, 'Old guide');
    await updating;
    assert.deepEqual(refreshed, ['New guide']);
    const filename = path.join(cachePath, 'Guide-North.xml');
    assert.match(await fs.readFile(filename, 'utf8'), /New guide/);
    await sources.saveListingProvider({ ...next, Id: 'GUIDE-NORTH' });
    assert.deepEqual(await fs.readdir(cachePath), ['GUIDE-NORTH.xml']);
    await sources.deleteListingsProvider('guide-north');
    assert.deepEqual(await fs.readdir(cachePath), []);
  } finally { release.resolve(); await sources.close(); await provider.close(); }
});

test('an admitted XMLTV download keeps its cache target while the next request reads the updated path', { timeout: 30000 }, async t => {
  const root = await ownedRoot(t), initial = path.join(root, 'initial-cache'), next = path.join(root, 'next-cache');
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let cachePath = initial, opened = 0, closed = 0;
  const provider = createXmlTvListingsProvider({ get cachePath() { return cachePath; }, source: testDouble<import('../../plugins/xmltv/provider.js').XmlTvSource>({
    async openRead() {
      if (++opened === 1) { entered.resolve(); await release.promise; }
      return { stream: [xml], async close() { closed++; } };
    },
  }) });
  const info = { Id: 'current', Path: '/mapped/guide.xml' }, pending = provider.getLineups(info, '', '');
  try {
    await Promise.race([entered.promise, pending.then(() => { throw new Error('The source completed before its held admission.'); })]);
    cachePath = next; release.resolve();
    const lineups = [{ Id: 'c1', Name: 'English' }];
    assert.deepEqual(await pending, lineups);
    assert.deepEqual(await fs.readFile(path.join(initial, 'current.xml')), xml);
    await assert.rejects(fs.readFile(path.join(next, 'current.xml')), { code: 'ENOENT' });
    assert.deepEqual(await provider.getLineups(info, '', ''), lineups);
    assert.deepEqual(await fs.readFile(path.join(next, 'current.xml')), xml);
    assert.deepEqual(await fs.readdir(initial), ['current.xml']);
    assert.deepEqual(await fs.readdir(next), ['current.xml']);
    assert.equal(opened, 2); assert.equal(closed, opened);
  } finally { release.resolve(); await Promise.allSettled([pending, provider.close()]); }
});

test('XMLTV can connect with only the plugin host owned temporary cache', { timeout: 30000 }, async t => {
  const root = await ownedRoot(t);
  const host = await PluginHost.open({ directory: path.join(root, 'host'), preinstalled: false });
  try {
    await host.install(path.resolve('plugins/xmltv'));
    await host.connect({});
    assert.equal(host.get('xmltv').status, 'active');
    assert.equal(fixtureValue(host.entries('listings')[0], "cachePath"), path.join(root, 'host', 'cache', 'xmltv', 'xmltv'));
  } finally { await host.close(); }
});

test('unsafe cache identities cannot create files outside the provider cache', { timeout: 30000 }, async t => {
  const root = await ownedRoot(t), cachePath = path.join(root, 'cache');
  let opened = 0;
  const provider = createXmlTvListingsProvider({ cachePath, source: testDouble<import('../../plugins/xmltv/provider.js').XmlTvSource>({ openRead() { opened++; throw new Error('Unexpected source admission.'); } }) });
  try {
    for (const Id of ['../escape', '..\\escape', '/absolute', 'C:\\alternate', 'stream:ads', 'nul\0id']) {
      await assert.rejects(provider.getLineups({ Id, Path: '/mapped.xml' }, '', ''), { code: 'invalid-path' });
    }
    assert.equal(opened, 0); assert.deepEqual(await fs.readdir(root), []);
  } finally { await provider.close(); }
});

test('a competing real cache writer cannot delete another admitted writer temporary file', { timeout: 30000 }, async t => {
  const root = await ownedRoot(t), cachePath = path.join(root, 'cache');
  const admitted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let opened = 0, closed = 0;
  const source = { async openRead() {
    const owner = ++opened;
    return { stream: (async function* () {
      if (owner === 1) { yield xml.subarray(0, 5); admitted.resolve(); await release.promise; yield xml.subarray(5); }
      else yield xml;
    })(), async close() { closed++; } };
  } };
  const first = createXmlTvListingsProvider({ cachePath, source: testDouble<import('../../plugins/xmltv/provider.js').XmlTvSource>(source) }), second = createXmlTvListingsProvider({ cachePath, source: testDouble<import('../../plugins/xmltv/provider.js').XmlTvSource>(source) });
  const info = { Id: 'same-id', Path: '/mapped.xml' }, pending = first.getLineups(info, '', '');
  pending.catch(() => {});
  try {
    await Promise.race([admitted.promise, pending.then(() => { throw new Error('The owner completed before the held write.'); })]);
    const temporary = path.join(cachePath, 'same-id.xml.tmp');
    assert.deepEqual(await fs.readFile(temporary), xml.subarray(0, 5));
    const competingInfo = { ...info, Id: process.platform === 'win32' ? 'SAME-ID' : info.Id };
    await assert.rejects(second.getLineups(competingInfo, '', ''), { code: 'EBUSY' });
    assert.deepEqual(await fs.readFile(temporary), xml.subarray(0, 5), 'A rejected owner must retain the admitted writer bytes.');
    release.resolve(); assert.deepEqual(await pending, [{ Id: 'c1', Name: 'English' }]);
    assert.equal(opened, 2); assert.equal(closed, 2);
    assert.deepEqual(await fs.readFile(path.join(cachePath, 'same-id.xml')), xml);
    assert.deepEqual(await fs.readdir(cachePath), ['same-id.xml']);
  } finally { release.resolve(); await Promise.allSettled([pending, first.close(), second.close()]); }
});

test('separately installed XMLTV packages protect shared cache files and release a failed writer', { timeout: 30000 }, async t => {
  const root = await ownedRoot(t), cachePath = path.join(root, 'cache'), sourceRoot = path.join(root, 'mapped');
  await fs.mkdir(sourceRoot);
  const filename = path.join(sourceRoot, 'guide.xml'); await fs.writeFile(filename, xml);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const failure = Object.assign(new Error('The controlled XMLTV cache write failed.'), { code: 'EIO' });
  let firstHost: Awaited<ReturnType<typeof PluginHost.open>> | undefined, secondHost: Awaited<ReturnType<typeof PluginHost.open>> | undefined, storage, pending: readonly object[] | PromiseLike<readonly object[]> | undefined, rejected: ReturnType<typeof assert.rejects> | undefined, held = true, opened = 0, closed = 0;
  try {
    firstHost = await PluginHost.open({ directory: path.join(root, 'first-host'), preinstalled: false,
      options: { xmltv: { cachePath, fileSystem: { ...fs, async open(...args: Parameters<typeof fs.open>) {
        const file = await fs.open(...args); opened++;
        return { async writeFile(bytes: string | Uint8Array<ArrayBufferLike>) {
          await file.writeFile(bytes);
          if (held) { held = false; entered.resolve(); await release.promise; throw failure; }
        }, async close() { await file.close(); closed++; } };
      } } } } });
    secondHost = await PluginHost.open({ directory: path.join(root, 'second-host'), preinstalled: false, options: { xmltv: { cachePath } } });
    await firstHost.install(path.resolve('plugins/local'));
    await firstHost.install(path.resolve('plugins/xmltv'));
    await secondHost.install(path.resolve('plugins/xmltv'));
    storage = await createConfiguredStorage(undefined, { plugins: firstHost });
    await storage.configure({ instances: [{ id: 'source', type: 'local', config: { root: sourceRoot } }],
      mounts: [{ path: '/source', instanceId: 'source', root: '/', capabilities: {} }],
      prefixes: [{ identityRoot: sourceRoot, accessRoot: '/source', style: process.platform === 'win32' ? 'windows' : 'posix',
        caseSensitive: process.platform !== 'win32', purpose: 'metadata', returnAccess: 'Both installed XMLTV packages read the same isolated mapped source.' }] });
    const services = { metadataVfs: storage.metadataVfs, metadataIdentityMap: storage.metadataIdentityMap };
    await firstHost.connect(services); await secondHost.connect(services);
    const first = firstHost.entries('listings')[0], second = secondHost.entries('listings')[0];
    const info = { Id: 'shared', Path: filename }, temporary = path.join(cachePath, 'shared.xml.tmp');
    pending = first.getLineups(info, '', '');
    rejected = assert.rejects(Promise.resolve(pending), (error: { code: string; message: string }) => error.code === failure.code && error.message === failure.message);
    void rejected.catch(() => {});
    await Promise.race([entered.promise, observationVariants(pending).then!(() => { throw new Error('The owner completed before its held write.'); })]);
    assert.deepEqual(await fs.readFile(temporary), xml);
    await assert.rejects(Reflect.apply(second.getLineups, second, [info, '', '']), { code: 'EBUSY' });
    assert.deepEqual(await fs.readFile(temporary), xml);
    release.resolve(); await rejected;
    assert.equal(opened, 1); assert.equal(closed, opened);
    assert.deepEqual(await fs.readdir(cachePath), []);
    assert.deepEqual(await second.getLineups(info, '', ''), [{ Id: 'c1', Name: 'English' }]);
    assert.deepEqual(await fs.readFile(path.join(cachePath, 'shared.xml')), xml);
    assert.deepEqual(await fs.readdir(cachePath), ['shared.xml']);
  } finally {
    release.resolve(); await Promise.allSettled([pending, rejected]);
    try { await secondHost?.close(); } finally { try { await firstHost?.close(); } finally { await storage?.close(); } }
  }
});

async function cacheAliasScenario(t: import('node:test').TestContext, mode: string) {
  const root = await ownedRoot(t), cachePath = path.join(root, 'cache'), alias = path.join(root, 'cache-alias');
  const sourceRoot = path.join(root, 'mapped'), filename = path.join(sourceRoot, 'guide.xml');
  const competingFilename = path.join(sourceRoot, 'competing.xml');
  const competingXml = Buffer.from('<tv><channel id="c2"><display-name>Competing ' + 'X'.repeat(1024) + '</display-name></channel></tv>');
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const failure = Object.assign(new Error('The controlled XMLTV alias cache write failed.'), { code: 'EIO' });
  const temporary = path.join(cachePath, 'shared.xml.tmp'), target = path.join(cachePath, 'shared.xml');
  const initialReport = { mode, scope: 'Two installed XMLTV packages, one actual cache directory through real and alias paths; no recording or encoding.',
    events: [] as Array<{ owner: unknown; phase: string; at: string; }>, diagnostics: [] as Array<{ owner: string; error: ReturnType<typeof describe> }>, cleanup: {} as Partial<Record<string, boolean | { error: FailureDescription }>> };
  const report: typeof initialReport & {
    paths?: { cachePath: string; alias: string; realCache: string; realAlias: string; };
    beforeCompetition?: Awaited<ReturnType<typeof cacheSnapshot>>;
    aliasPrefix?: Awaited<ReturnType<typeof snapshot>>;
    competing?: ReturnType<typeof outcome>;
    afterCompetition?: Awaited<ReturnType<typeof cacheSnapshot>>;
    first?: ReturnType<typeof outcome>;
    afterFirst?: Awaited<ReturnType<typeof cacheSnapshot>>;
    retry?: ReturnType<typeof outcome>;
    afterRetry?: Awaited<ReturnType<typeof cacheSnapshot>>;
    afterClose?: Awaited<ReturnType<typeof cacheSnapshot>>;
    sourcesAfterClose?: { first: Awaited<ReturnType<typeof snapshot>>; competing: Awaited<ReturnType<typeof snapshot>> };
    afterCloseFailure?: ReturnType<typeof describe>;
  } = initialReport;
  type FailureDescription = Record<string, unknown> & { cause?: FailureDescription; errors?: FailureDescription[] };
  const describe = (reason: unknown, seen = new Set<object>()): FailureDescription => {
    if (reason === null || typeof reason !== 'object') return { valueType: typeof reason,
      ...(reason === undefined ? {} : { value: typeof reason === 'bigint' || typeof reason === 'symbol' ? String(reason) : reason }) };
    if (seen.has(reason)) return { repeatedCause: true };
    seen.add(reason);
    const errors = failureProperty(reason, 'errors');
    return { ...errorDiagnostic(reason), ...(Object.hasOwn(reason, 'cause') ? { cause: describe(failureProperty(reason, 'cause'), seen) } : {}),
      ...(Array.isArray(errors) ? { errors: errors.map(value => describe(value, seen)) } : {}) };
  };
  const observe = (pending: Work <readonly object[]>) => Promise.resolve(pending).then(value => ({ fulfilled: true, value }), reason => ({ fulfilled: false, reason }));
  const outcome = (observed: { fulfilled: boolean; reason?: unknown }) => observed.fulfilled ? observed : { fulfilled: false, reason: describe(observed.reason!) };
  const mark = (owner: string, phase: string) => report.events.push({ owner, phase, at: new Date().toISOString() });
  const snapshot = async (file: string) => {
    try {
      const bytes = await fs.readFile(file);
      return { exists: true, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), bytesBase64: bytes.toString('base64') };
    } catch (reason) { if (failureProperty(reason, 'code') === 'ENOENT') return { exists: false }; throw reason; }
  };
  const cacheSnapshot = async () => ({ temporary: await snapshot(temporary), target: await snapshot(target),
    names: (await fs.readdir(cachePath)).sort() });
  let firstHost: Awaited<ReturnType<typeof PluginHost.open>> | undefined, secondHost: Awaited<ReturnType<typeof PluginHost.open>> | undefined, storage, firstPending: ReturnType<typeof observe> | undefined, competingPending: ReturnType<typeof observe> | undefined, firstResult: Awaited<typeof firstPending>, competingResult: Awaited<typeof competingPending>, retryResult: Awaited<ReturnType<typeof observe>> | undefined;
  let primary, failed = false, held = true;
  const cleanupErrors = [];
  try {
    await fs.mkdir(cachePath); await fs.mkdir(sourceRoot);
    await fs.symlink(cachePath, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await fs.writeFile(filename, xml); await fs.writeFile(competingFilename, competingXml);
    report.paths = { cachePath, alias, realCache: await fs.realpath(cachePath), realAlias: await fs.realpath(alias) };
    firstHost = await PluginHost.open({ directory: path.join(root, 'first-host'), preinstalled: false,
      onError: (reason: { name: unknown; code: unknown; message: unknown; stack: unknown; }) => report.diagnostics.push({ owner: 'first-host', error: describe(reason) }),
      options: { xmltv: { cachePath, logger: { error: (reason: { name: unknown; code: unknown; message: unknown; stack: unknown; }) => report.diagnostics.push({ owner: 'first-provider', error: describe(reason) }) },
        fileSystem: { ...fs, async open(...args: Parameters<typeof fs.open>) {
          const file = await fs.open(...args); mark('first-cache-file', 'opened');
          return { async writeFile(bytes: string | Uint8Array<ArrayBufferLike>) {
            if (!held) return file.writeFile(bytes);
            held = false;
            await file.writeFile((bytes as { subarray: (arg1: number, arg2: number) => string | Uint8Array<ArrayBuffer | SharedArrayBuffer> }).subarray(0, 5)); mark('first-cache-file', 'prefix-written'); entered.resolve();
            await release.promise;
            if (mode === 'write-failure') throw failure;
            await file.writeFile((bytes as { subarray: (arg1: number) => string | Uint8Array<ArrayBuffer | SharedArrayBuffer> }).subarray(5)); mark('first-cache-file', 'body-written');
          }, async close() {
            mark('first-cache-file', 'close-started'); await file.close(); mark('first-cache-file', 'close-settled');
          } };
        } } } } });
    secondHost = await PluginHost.open({ directory: path.join(root, 'second-host'), preinstalled: false,
      onError: (reason: { name: unknown; code: unknown; message: unknown; stack: unknown; }) => report.diagnostics.push({ owner: 'second-host', error: describe(reason) }),
      options: { xmltv: { cachePath: alias,
        logger: { error: (reason: { name: unknown; code: unknown; message: unknown; stack: unknown; }) => report.diagnostics.push({ owner: 'second-provider', error: describe(reason) }) } } } });
    await firstHost.install(path.resolve('plugins/local'));
    await firstHost.install(path.resolve('plugins/xmltv')); await secondHost.install(path.resolve('plugins/xmltv'));
    storage = await createConfiguredStorage(undefined, { plugins: firstHost });
    await storage.configure({ instances: [{ id: 'source', type: 'local', config: { root: sourceRoot } }],
      mounts: [{ path: '/source', instanceId: 'source', root: '/', capabilities: {} }],
      prefixes: [{ identityRoot: sourceRoot, accessRoot: '/source', style: process.platform === 'win32' ? 'windows' : 'posix',
        caseSensitive: process.platform !== 'win32', purpose: 'metadata', returnAccess: 'Both installed XMLTV packages read declared real source files while their cache roots alias one directory.' }] });
    const services = { metadataVfs: storage.metadataVfs, metadataIdentityMap: storage.metadataIdentityMap };
    await firstHost.connect(services); await secondHost.connect(services);
    const first = firstHost.entries('listings')[0], second = secondHost.entries('listings')[0];
    const info = { Id: 'shared', Path: filename }, competingInfo = { Id: 'shared', Path: competingFilename };
    firstPending = observe(first.getLineups(info, '', ''));
    await Promise.race([entered.promise, firstPending.then(value => { throw new Error('The first writer ended before its held prefix.', { cause: value }); })]);
    report.beforeCompetition = await cacheSnapshot();
    report.aliasPrefix = await snapshot(path.join(alias, 'shared.xml.tmp'));
    assert.equal(report.beforeCompetition.temporary.bytesBase64, xml.subarray(0, 5).toString('base64'));
    assert.deepEqual(report.aliasPrefix, report.beforeCompetition.temporary);
    competingPending = observe(second.getLineups(competingInfo, '', ''));
    competingResult = await competingPending; report.competing = outcome(competingResult);
    report.afterCompetition = await cacheSnapshot();
    release.resolve(); firstResult = await firstPending; report.first = outcome(firstResult);
    report.afterFirst = await cacheSnapshot();
    retryResult = await observe(second.getLineups(competingInfo, '', '')); report.retry = outcome(retryResult);
    report.afterRetry = await cacheSnapshot();
  } catch (reason) { primary = reason; failed = true; }
  finally {
    release.resolve(); await Promise.allSettled([firstPending, competingPending]);
    for (const [owner, resource] of [['second-host', secondHost], ['first-host', firstHost], ['storage', storage]] satisfies [unknown, unknown][]) {
      if (!resource) continue;
      try { mark(owner, 'close-started'); await resource.close(); mark(owner, 'close-settled'); report.cleanup[owner] = true; }
      catch (reason) { cleanupErrors.push(reason); report.cleanup[owner] = { error: describe(reason) }; }
    }
    try {
      report.afterClose = await cacheSnapshot();
      report.sourcesAfterClose = { first: await snapshot(filename), competing: await snapshot(competingFilename) };
    } catch (reason) {
      report.afterCloseFailure = describe(reason);
      if (failed) cleanupErrors.push(reason); else { primary = reason; failed = true; }
    }
    try {
      const output = path.join(validationOutputRoot(), 'xmltv-cache-alias-' + mode + '-' + randomUUID() + '.json');
      assertValidationOutputChild(output); await fs.mkdir(path.dirname(output), { recursive: true });
      await fs.writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
      t.diagnostic(JSON.stringify({ mode, report: output }));
    } catch (reason) {
      try { t.diagnostic(JSON.stringify({ mode, report, diagnosticError: describe(reason) })); } catch { /* Keep the original business or close outcome. */ }
    }
  }
  if (cleanupErrors.length) throw new AggregateError(failed ? [primary, ...cleanupErrors] : cleanupErrors,
    ((failureProperty(primary, 'message') ?? 'XMLTV alias cache consumers failed to close.') as string), failed ? { cause: primary } : undefined);
  if (failed) throw primary;
  assert.equal(competingResult!.fulfilled, false, 'A competing alias must not open or publish through the held writer path.');
  assert.equal(observationVariants(competingResult)!.reason.code, 'EBUSY');
  assert.deepEqual(report.afterCompetition!.temporary, report.beforeCompetition!.temporary);
  assert.equal(report.afterCompetition!.target.exists, false);
  if (mode === 'publish') {
    assert.equal(firstResult!.fulfilled, true); assert.deepEqual(observationVariants(firstResult)!.value, [{ Id: 'c1', Name: 'English' }]);
    assert.equal(report.afterFirst!.target.bytesBase64, xml.toString('base64'));
    assert.equal(retryResult!.fulfilled, true); assert.deepEqual(observationVariants(retryResult)!.value, observationVariants(firstResult)!.value);
  } else {
    assert.equal(firstResult!.fulfilled, false); assert.equal(observationVariants(firstResult)!.reason.code, failure.code);
    assert.equal(observationVariants(firstResult)!.reason.message, failure.message);
    assert.deepEqual(report.afterFirst!.names, []);
    assert.equal(retryResult!.fulfilled, true);
    assert.deepEqual(observationVariants(retryResult)!.value, [{ Id: 'c2', Name: 'Competing ' + 'X'.repeat(1024) }]);
  }
  assert.equal(report.afterClose!.target.bytesBase64, (mode === 'publish' ? xml : competingXml).toString('base64'));
  assert.deepEqual(report.afterClose!.names, ['shared.xml']);
  assert.equal(report.sourcesAfterClose!.first.bytesBase64, xml.toString('base64'));
  assert.equal(report.sourcesAfterClose!.competing.bytesBase64, competingXml.toString('base64'));
}

test('XMLTV directory aliases protect a held real cache writer through publication', { timeout: 30000 },
  t => cacheAliasScenario(t, 'publish'));
test('XMLTV directory aliases protect a held real cache writer through write failure', { timeout: 30000 },
  t => cacheAliasScenario(t, 'write-failure'));

test('a failed source open removes an abandoned temporary file without creating a cache', { timeout: 30000 }, async t => {
  const root = await ownedRoot(t), cachePath = path.join(root, 'cache');
  await fs.mkdir(cachePath); await fs.writeFile(path.join(cachePath, 'abandoned.xml.tmp'), 'abandoned bytes');
  const provider = createXmlTvListingsProvider({ cachePath, source: testDouble<import('../../plugins/xmltv/provider.js').XmlTvSource>({ async openRead() {
    throw Object.assign(new Error('The controlled mapped source is missing.'), { code: 'ENOENT' });
  } }) });
  try {
    await assert.rejects(provider.getLineups({ Id: 'abandoned', Path: '/mapped.xml' }, '', ''), { code: 'ENOENT' });
    assert.deepEqual(await fs.readdir(cachePath), []);
  } finally { await provider.close(); }
});

test('abandoned temporary-file cleanup excludes a new writer until unlink completes', { timeout: 30000 }, async t => {
  const root = await ownedRoot(t), cachePath = path.join(root, 'cache');
  const temporary = path.join(cachePath, 'same-id.xml.tmp');
  await fs.mkdir(cachePath); await fs.writeFile(temporary, 'abandoned bytes');
  const removing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let sourceClosed = 0;
  const first = createXmlTvListingsProvider({ cachePath, fileSystem: { ...fs, async unlink(filename) {
    removing.resolve(); await release.promise; return fs.unlink(filename);
  } }, source: testDouble<import('../../plugins/xmltv/provider.js').XmlTvSource>({ async openRead() {
    throw Object.assign(new Error('The controlled mapped source is missing.'), { code: 'ENOENT' });
  } }) });
  const second = createXmlTvListingsProvider({ cachePath, source: testDouble<import('../../plugins/xmltv/provider.js').XmlTvSource>({ async openRead() {
    return { stream: [xml], async close() { sourceClosed++; } };
  } }) });
  const info = { Id: 'same-id', Path: '/mapped.xml' }, pending = first.getLineups(info, '', '');
  const rejected = assert.rejects(pending, error => failureProperty(error, 'code') === 'ENOENT');
  try {
    await Promise.race([removing.promise, pending.then(() => { throw new Error('The owner completed before cleanup admission.'); })]);
    await assert.rejects(second.getLineups(info, '', ''));
    assert.equal(sourceClosed, 1);
    assert.equal(await fs.readFile(temporary, 'utf8'), 'abandoned bytes');
    release.resolve(); await rejected;
    assert.deepEqual(await fs.readdir(cachePath), []);
    assert.deepEqual(await second.getLineups(info, '', ''), [{ Id: 'c1', Name: 'English' }]);
    assert.equal(sourceClosed, 2);
    assert.deepEqual(await fs.readFile(path.join(cachePath, 'same-id.xml')), xml);
    assert.deepEqual(await fs.readdir(cachePath), ['same-id.xml']);
  } finally { release.resolve(); await Promise.allSettled([pending, rejected, first.close(), second.close()]); }
});

test('close cancels admitted real file writes, rejects new work and drains the source close owner', { timeout: 30000 }, async t => {
  const root = await ownedRoot(t), cachePath = path.join(root, 'cache');
  const admitted = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>(), closingSource = Promise.withResolvers<void>(), releaseClose = Promise.withResolvers<void>();
  let sourceClosed = 0, providerClosed = false, sourceSignal: AbortSignal | undefined;
  const provider = createXmlTvListingsProvider({ cachePath, source: testDouble<import('../../plugins/xmltv/provider.js').XmlTvSource>({ async openRead(_identity, { signal }) {
    sourceSignal = signal;
    const abort = () => aborted.reject(signal!.reason); signal!.addEventListener('abort', abort, { once: true });
    // Attach before the first pull: shutdown may arrive between admission and iteration.
    aborted.promise.catch(() => {});
    return { stream: (async function* () { yield xml.subarray(0, 5); admitted.resolve(); await aborted.promise; })(),
      async close() { closingSource.resolve(); await releaseClose.promise; sourceClosed++; signal!.removeEventListener('abort', abort); } };
  } }) });
  const pending = provider.getLineups({ Id: 'held', Path: '/mapped.xml' }, '', ''), rejected = assert.rejects(pending, error => {
    assert.equal(sourceSignal!.aborted, true); assert.equal(failureProperty(error, 'message'), sourceSignal!.reason.message);
    assert.equal(failureProperty(error, 'code'), sourceSignal!.reason.code); return true;
  });
  let closing: Promise<void> | undefined;
  try {
    await Promise.race([admitted.promise, pending.then(() => { throw new Error('The owner completed before the held write.'); })]);
    closing = provider.close().then(() => { providerClosed = true; });
    await closingSource.promise; await turn();
    assert.equal(providerClosed, false, 'Provider shutdown must wait for its admitted source owner.');
    await assert.rejects(provider.getChannels({ Id: 'new', Path: '/mapped.xml' }), { status: 503 });
    assert.deepEqual(await fs.readdir(cachePath), []);
    releaseClose.resolve(); await Promise.all([closing, rejected]);
    assert.equal(sourceClosed, 1); assert.equal(providerClosed, true);
  } finally { releaseClose.resolve(); aborted.reject(new DOMException('Test cleanup.', 'AbortError')); await Promise.allSettled([pending, closing, provider.close()]); }
});
