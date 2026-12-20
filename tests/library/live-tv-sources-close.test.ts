import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';

import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildLiveTvFixturePackage } from '../helpers/live-tv-plugin-package.ts';
import { LiveTvService } from '../../src/library/live-tv-service.js';
import { liveTvConfigurationReader } from '../../src/core/live-tv-configuration-store.js';
import { LiveTvSourcesService } from '../../src/library/live-tv-sources-service.js';
import { LiveTvRecordingFolders } from '../../src/library/live-tv-recording-folders.js';
import { PluginHost } from '../../src/plugins/host.js';

const failureFields = (error: Error) => ({ message: error?.message, code: failureProperty(error, 'code') ?? null,
  status: failureProperty(error, 'status') ?? failureProperty(error, 'statusCode') ?? null });

test('a concurrent configuration save wins while an installed tuner is validating a conditional edit', { timeout: 30000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-conditional-tuner-'));
  const configurationDirectoryPath = path.join(root, 'config'), filename = path.join(configurationDirectoryPath, 'livetv.xml');
  const liveTv = new LiveTvService({ configurationDirectoryPath });
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const plugins = await PluginHost.open({ directory: path.join(root, 'plugins'), preinstalled: false,
    options: { 'source-controls': { tuners: [{ name: 'Conditional tuner', type: 'controlled' }], listings: [],
      async invoke(_kind: string, method: string) {
        assert.equal(method, 'validate');
        entered.resolve(); await finish.promise;
      } } } });
  let checks = 0, refreshes = 0;
  const sources = new LiveTvSourcesService({ liveTv, plugins, refreshGuide() { refreshes++; } });
  try {
    await plugins.install(await buildLiveTvFixturePackage(new URL('./fixtures/live-tv-sources/plugin/', import.meta.url), root));
    const initial = { ...liveTvConfigurationReader.defaultConfiguration('livetv'), GuideDays: 2, TunerHosts: [] };
    await liveTv.saveConfiguration(initial);
    const conflict = new Error('Changed during validation');
    const rejected = assert.rejects(sources.saveTunerHost({ Type: 'controlled' }, { check(current) {
      checks++;
      if (current?.GuideDays !== 2) throw conflict;
    } }), error => error === conflict);
    await entered.promise;
    const updated = { ...initial, GuideDays: 5 };
    await liveTv.saveConfiguration(updated);
    const persisted = await fs.readFile(filename);
    finish.resolve(); await rejected;
    assert.equal(checks, 2);
    assert.equal(refreshes, 0);
    assert.deepEqual(initial.TunerHosts, []);
    assert.deepEqual(await liveTv.getConfiguration(), updated);
    assert.deepEqual(await fs.readFile(filename), persisted);
  } finally {
    finish.resolve(); await sources.close(); await liveTv.close(); await plugins.close();
    await fs.rm(root, { force: true, recursive: true });
  }
});

for (const observer of [false, true]) for (const validationFails of [false, true]) {
  test(`admitted source validation ${validationFails ? 'failure' : 'success'} drains close ${observer ? 'with' : 'without'} a recording-folder observer`, {
    timeout: 15000,
  }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-source-close-'));
    const configurationDirectoryPath = path.join(root, 'config'), dataPath = path.join(root, 'data');
    await fs.mkdir(configurationDirectoryPath); await fs.mkdir(dataPath);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const validationFailure = new Error('Controlled provider validation failure.');
    let liveTv: InstanceType<typeof LiveTvService>, plugins: Awaited<ReturnType<typeof PluginHost.open>>, sources: InstanceType<typeof LiveTvSourcesService>, recordingFolders: InstanceType<typeof LiveTvRecordingFolders> | undefined, admissionClosed = false, opens = 0, closes = 0, pending: ReturnType<typeof sources.saveTunerHost>;
    const events: string[] = [], counts = { reserved: 0, released: 0, reconciles: 0, refreshes: 0 };
    t.after(async () => {
      release.resolve(); await Promise.allSettled([pending]);
      await sources?.close(); await liveTv?.close(); await recordingFolders?.close(); await plugins?.close();
      assert.equal(opens, closes);
      assert.equal(counts.reserved, counts.released);
      assert.equal(path.dirname(root), path.resolve(os.tmpdir())); assert.ok(path.basename(root).startsWith('mm-source-close-'));
      await fs.rm(root, { recursive: true, force: true });
    });
    liveTv = new LiveTvService({ configurationDirectoryPath, fileSystem: { ...fs, async open(...args) {
      const file = await fs.open(...args); opens++;
      return { writeFile: (...values) => file.writeFile(...values), async close() { try { await file.close(); } finally { closes++; } } };
    } } });
    const initial = liveTvConfigurationReader.defaultConfiguration('livetv'); await liveTv.saveConfiguration(initial);
    const filename = path.join(configurationDirectoryPath, 'livetv.xml'), before = await fs.readFile(filename);
    if (observer) {
      const libraryConfiguration = { admitOperation() {
        if (admissionClosed) throw new Error('Library admission is closed.');
        counts.reserved++;
        return { async getVirtualFolders() { counts.reconciles++; return []; }, release() { counts.released++; } };
      } };
      recordingFolders = new LiveTvRecordingFolders({ liveTv, libraryConfiguration: testDouble<import('../../src/library/library-configuration-service.js').LibraryConfigurationService>(libraryConfiguration), dataPath,
        mediaAssets: { stat: async () => { throw Object.assign(new Error('Controlled absent recording directory.'), { code: 'ENOENT' }); } },
        queueLibraryScan: async () => {} });
      recordingFolders.start();
    }
    const capability = liveTv.admitMutation(); capability.release(); capability.release();
    await assert.rejects(capability.getConfiguration(), { status: 503 });
    await assert.rejects(capability.saveConfiguration(initial), { status: 503 });
    const baseline = { ...counts };
    liveTv.on('updating', () => events.push('updating')); liveTv.on('updated', () => events.push('updated'));
    plugins = await PluginHost.open({ directory: path.join(root, 'plugins'), preinstalled: false,
      options: { 'source-controls': { tuners: [{ type: 'controlled', name: 'Controlled tuner' }], listings: [],
        async invoke(_kind: unknown, method: unknown, _definition: unknown, args: Array<{ signal: unknown }>) {
          assert.ok(args.at(-1)!.signal instanceof AbortSignal);
          if (method === 'validate') { entered.resolve(); await release.promise; if (validationFails) throw validationFailure; }
          else return [];
        } } } });
    await plugins.install(await buildLiveTvFixturePackage(new URL('./fixtures/live-tv-sources/plugin/', import.meta.url), root));
    sources = new LiveTvSourcesService({ liveTv, plugins,
      refreshGuide: () => { counts.refreshes++; } });
    pending = sources.saveTunerHost({ Type: 'controlled', FriendlyName: 'Admitted tuner' });
    const outcome = Promise.allSettled([pending]);
    assert.equal(counts.reserved - baseline.reserved, observer ? 1 : 0, 'The root observer reservation precedes the provider await.');
    await entered.promise;
    let sourcesClosed = false, configurationClosed = false;
    const closingSources = sources.close().then(() => { sourcesClosed = true; });
    const closingConfiguration = liveTv.close().then(() => { configurationClosed = true; });
    admissionClosed = true;
    const closingFolders = recordingFolders?.close();
    await assert.rejects(sources.saveTunerHost({ Type: 'controlled' }), { status: 503 });
    assert.throws(() => liveTv.admitMutation(), { status: 503 });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(sourcesClosed, false); assert.equal(configurationClosed, false);
    release.resolve();
    const [result] = await outcome;
    if (validationFails) { assert.equal(result.status, 'rejected'); assert.deepEqual(failureFields(result.reason), failureFields(validationFailure)); }
    else { assert.equal(result.status, 'fulfilled'); assert.match(result.value.Id!, /^[a-f\d]{32}$/u); }
    await Promise.all([closingSources, closingConfiguration, closingFolders]);
    assert.equal(sourcesClosed, true); assert.equal(configurationClosed, true);
    assert.deepEqual(events, validationFails ? [] : ['updating', 'updated']);
    assert.equal(counts.reconciles, validationFails || !observer ? 0 : 1);
    assert.equal(counts.refreshes, validationFails ? 0 : 1);
    assert.equal(counts.reserved - baseline.reserved, observer ? 1 : 0, 'A child save must share the pre-admitted dependency group.');
    assert.equal(counts.released, counts.reserved);
    if (validationFails) assert.deepEqual(await fs.readFile(filename), before);
    else assert.notDeepEqual(await fs.readFile(filename), before);
  });
}
