import { testDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { BrandingConfigurationStore } from '../../src/branding/configuration.js';
import { Localization } from '../../src/core/i18n.js';
import { readAuthorization } from '../../src/core/authorization.js';
import { compileNativeIgnoreRegex, foldNativeIgnoreCase } from '../../src/core/native-ignore-regex.js';
import { compileNativeBackreferences } from '../../src/core/native-ignore-backreferences.js';
import { ServerConfigurationPaths } from '../../src/core/server-configuration-paths.js';
import { SystemLifecycle } from '../../src/system/lifecycle.js';
import { writeBackupArchive } from '../../src/system/backup-archive.js';

test('Localization.negotiate handles malformed Accept-Language in linear time and multi-slash URLs without throwing', () => {
  const i18n = new Localization();
  const hugeMalformed = 'a'.repeat(12000) + ';invalid, zh-CN';
  const start = performance.now();
  const negotiated = i18n.negotiate({ url: '//[::1', headers: { 'accept-language': hugeMalformed } });
  assert.ok(performance.now() - start < 500, 'Accept-Language negotiation must not exhibit quadratic slowdown');
  assert.equal(negotiated.culture, 'zh-CN');
  const auth = readAuthorization({ url: '//[::1?ApiKey=testkey', headers: {} });
  assert.equal(auth.Token, 'testkey');
});

test('compileNativeIgnoreRegex preserves \\k<N> followed by digits and bounds backtracking/depth', () => {
  const regex = compileNativeIgnoreRegex('(a)(b)\\k<2>0');
  assert.equal(regex.test(foldNativeIgnoreCase('abb0')), true);
  assert.equal(regex.test(foldNativeIgnoreCase('ab20')), false);
  const longPath = foldNativeIgnoreCase('a'.repeat(6000) + 'b');
  const star = compileNativeIgnoreRegex('(a).*\\1');
  assert.equal(star.test(longPath), true);
  const redos = compileNativeIgnoreRegex('((a+)+)\\1z');
  const started = performance.now();
  assert.equal(redos.test(foldNativeIgnoreCase('a'.repeat(40) + '!')), false);
  assert.ok(performance.now() - started < 2000, 'Backtracking step budget must bound worst-case matching');
});

test('ignore lookarounds share capture numbering and preserve the cursor', () => {
  for (const [pattern, matching, different] of [
    [String.raw`^(?=(thumb))\1-(poster)\2$`, 'thumb-posterposter', 'thumb-posterthumb'],
    [String.raw`^([a-z]+)-(?=\1\.nfo$)`, 'cover-cover.nfo', 'cover-background.nfo'],
    [String.raw`(?<=\1(art))\.\1$`, 'artart.art', 'art.art'],
    [String.raw`^(?!(movie))(poster)\2\.jpg$`, 'posterposter.jpg', 'poster.jpg'],
  ] satisfies [unknown, unknown, unknown][]) {
    const rule = compileNativeIgnoreRegex(pattern);
    assert.equal(rule.test(foldNativeIgnoreCase(matching)), true, pattern);
    assert.equal(rule.test(foldNativeIgnoreCase(different)), false, pattern);
  }
});

test('ServerConfigurationPaths probes POSIX and URI metadata paths with matching path style', async () => {
  const seen: Array<string[]> = [];
  const metadataFileSystem = {
    stat: async (value: string) => { seen.push(['stat', value]); return { isDirectory: () => true }; },
    writeFile: async (value: string) => { seen.push(['write', value]); },
    unlink: async (value: string) => { seen.push(['unlink', value]); }
  };
  const paths = new ServerConfigurationPaths({ applicationPaths: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof ServerConfigurationPaths>[0]>["applicationPaths"]>>({}), metadataFileSystem });
  await paths.validateMetadata({ MetadataPath: '' }, { MetadataPath: '/mnt/meta' });
  await paths.validateMetadata({ MetadataPath: '' }, { MetadataPath: 'webdav://host.example/meta/' });
  assert.match(seen[1][1], /^\/mnt\/meta\/[0-9a-f-]+$/u);
  assert.match(seen[4][1], /^webdav:\/\/host\.example\/meta\/[0-9a-f-]+$/u);
});

test('checked ignore matching distinguishes budget exhaustion from a completed non-match', () => {
  const expression = '^/media/Title$';
  assert.equal(compileNativeBackreferences(expression).test('/music/Title', { throwOnLimit: true }), false);
  assert.throws(() => compileNativeBackreferences(expression, { maxSteps: 2 }).test('/media/Title', { throwOnLimit: true }),
    { code: 'ignore-rule-limit' });
});

test('BrandingConfigurationStore rejects dangling link before writeFile', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-branding-dangling-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const danglingDir = path.join(root, 'config-dangling');
  await symlink(path.join(root, 'nonexistent-target'), danglingDir, process.platform === 'win32' ? 'junction' : 'dir');
  const store = new BrandingConfigurationStore({ configurationDirectoryPath: danglingDir });
  t.after(() => store.close());
  await assert.rejects(store.save({ CustomCss: 'x' }), { code: 'unsafe-configuration-path' });
  if (process.platform !== 'win32') {
    const configDir = path.join(root, 'config');
    await mkdir(configDir);
    await symlink(path.join(root, 'escaped.xml'), path.join(configDir, 'branding.xml'), 'file');
    const fileStore = new BrandingConfigurationStore({ configurationDirectoryPath: configDir });
    t.after(() => fileStore.close());
    await assert.rejects(fileStore.save({ CustomCss: 'x' }), { code: 'unsafe-configuration-path' });
  }
});

test('writeBackupArchive enforces shared ZIP entry limit before publishing', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-backup-limit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stage = path.join(root, 'stage'), archive = path.join(root, 'out.zip');
  await mkdir(stage);
  const manifest = { DateCreated: new Date().toISOString(), ServerVersion: '10.11.0', BackupEngineVersion: '1.0.0',
    Options: { Database: false, Metadata: false, Subtitles: false, Trickplay: false } };
  await assert.rejects(
    writeBackupArchive(archive, stage, manifest, { format: 'test' }, async save => {
      await save('a', [Buffer.from('1')]);
      await save('b', [Buffer.from('2')]);
      await save('c', [Buffer.from('3')]);
    }, { maxEntries: 4 }),
    /maximum supported ZIP entry count/u
  );
});

test('SystemLifecycle scopes shutdown reservations to their generation and cleanly exits when closed during startup', async () => {
  let generation = 0;
  const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const reservations: Array<Readonly<{ commit(): void; cancel(): void; }>> = [] as Readonly<{ commit(): void; cancel(): void; }>[];
  const lifecycle = new SystemLifecycle({
    start: async ({ systemLifecycle }) => {
      const current = generation++;
      if (current === 0) {
        reservations.push(systemLifecycle.admit('shutdown'));
        reservations.push(systemLifecycle.admit('restart'));
      }
      started[current].resolve();
      return { close: async () => {} };
    }
  });
  const running = lifecycle.run();
  await started[0].promise;
  // Commit restart first, then commit the stale shutdown reservation from generation 0.
  reservations[1].commit();
  await started[1].promise;
  reservations[0].commit();
  await new Promise<void>(resolve => setTimeout(resolve, 20));
  // Generation 1 must still be accepting (stale gen-0 shutdown did not kill it).
  const gen1 = lifecycle.admit('shutdown');
  gen1.commit();
  await running;

  // Startup interrupted by lifecycle.close() should resolve cleanly without throwing.
  const startupEntered = Promise.withResolvers<void>();
  const closingLifecycle = new SystemLifecycle({
    start: async ({ onApplication }) => {
      const controller = new AbortController();
      onApplication({ close: async () => { controller.abort(Object.assign(new Error('closing'), { name: 'AbortError' })); } });
      startupEntered.resolve();
      await new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true }));
      return { close: async () => {} };
    }
  });
  const startRun = closingLifecycle.run();
  await startupEntered.promise;
  assert.equal(closingLifecycle.closing, false);
  const closing = closingLifecycle.close();
  assert.equal(closingLifecycle.closing, true);
  await closing;
  await startRun;
});
