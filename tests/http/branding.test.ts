

import type { BinaryLike } from 'node:crypto';
import { testDouble } from '../helpers/test-double.ts';
import { fixtureField, fixtureString, requireFixture } from '../helpers/required-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { listeningPort } from '../helpers/listening-port.ts';
import { testFileSystem } from '../storage/plugin-files.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { MIMEType } from 'node:util';
import { Readable } from 'node:stream';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm, chmod, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BrandingConfigurationStore, defaultBrandingOptions, readBrandingOptions } from '../../src/branding/configuration.js';
import { BrandingService } from '../../src/branding/service.js';
import { ImageService } from '../../src/images/service.js';
import { createTestApplication, fixtureAuthentication } from '../helpers/application.ts';
import { MIN_DATE } from '../../src/library/records.js';
import { parseLosslessJson } from '../../src/core/json.js';
import { projectBrandingHttpBody, projectBrandingFixtureState } from '../helpers/branding-fixture-projection.ts';
import { rawHttp } from '../images/http-client.ts';
import { imageHeaderProjection } from '../images/header-projection.ts';
import { imageUploadExtension, decodeBase64Stream } from '../../src/images/upload.js';
import { escapeXml } from '../../src/core/xml.js';
import { AuthenticationService } from '../../src/users/authentication-service.js';

const fixture = new URL('./fixtures/branding/', import.meta.url);
const [nativeBytes, inputBytes, proofBytes] = await Promise.all(['native.json', 'input.json', 'provenance.json'].map(name => readFile(new URL(name, fixture))));
const native = parseLosslessJson(nativeBytes.toString('utf8')) as typeof import('./fixtures/branding/native.json'), input: typeof import('./fixtures/branding/input.json') = JSON.parse(inputBytes.toString('utf8')), proof: typeof import('./fixtures/branding/provenance.json') = JSON.parse(proofBytes.toString('utf8'));
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');

test('branding recordings bind actual MVC, named configuration, XML, files, MIME and Base64 transforms', async () => {
  assert.equal(hash(nativeBytes), proof.nativeSha256); assert.equal(hash(inputBytes), proof.inputSha256);
  assert.equal(native!.inputSha256, proof.inputSha256);
  for (const key of (['actualControllers', 'actualNamedConfiguration', 'actualXmlSerializer', 'actualBase64Stream', 'realFiles', 'processorControlled', 'authenticationControlled'] as const)) assert.equal(native![key], true);
  assert.equal(proof.build.status, 0); assert.equal(proof.process.status, 0);
  assert.deepEqual(native!.results.map((row) => row.name), input.cases.map((row) => row.name));
  for (const source of proof.oracleSources) assert.equal(hash(await readFile(source.name === 'Directory.Build.props'
    ? new URL('../Directory.Build.props', import.meta.url) : new URL(source.name, fixture))), source.sha256);
  for (const sample of native!.mimeSamples) assert.equal(imageUploadExtension(sample.contentType), sample.extension, String(sample.contentType));
  assert.equal(native!.imageMimes.length, 87);
  for (const sample of native!.imageMimes) assert.equal(imageUploadExtension(sample.mimeType), sample.extension, sample.mimeType);
});

test('image Base64 streams retain complete-block rejection, discarded tails and committed output prefixes', async t => {
  for (const sample of input.streams) await t.test(sample.name, async () => {
    const chunks: Array<Buffer<ArrayBuffer>> = [], observation = native!.transforms.find((value) => value.name === sample.name);
    let failed = false;
    try { for await (const chunk of decodeBase64Stream(sample.chunks.map((value) => Buffer.from(value)))) chunks.push(chunk); }
    catch (error) { assert.equal(failureProperty(error, 'code'), 'invalid-base64'); failed = true; }
    assert.equal(failed, observation!.failure != null); assert.equal(Buffer.concat(chunks).toString('base64'), observation!.bytes);
  });
});

test('branding HTTP matches native actions and retains existing files after failed uploads', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'branding-http-'));
  t.after(async () => { assert.equal(path.dirname(root), os.tmpdir()); assert.ok(path.basename(root).startsWith('branding-http-')); await rm(root, { recursive: true, force: true }); });
  for (const sample of input.cases) await t.test(sample.name, async () => {
    const directory = path.join(root, sample.name), dataPath = path.join(directory, 'data'), configPath = path.join(directory, 'config');
    await mkdir(dataPath, { recursive: true }); await mkdir(configPath);
    const options = { ...defaultBrandingOptions(), ...sample.initial };
    if (options.SplashscreenLocation != null && options.SplashscreenLocation !== ' ') options.SplashscreenLocation = path.join(dataPath, options.SplashscreenLocation);
    const filename = path.join(configPath, 'branding.xml');
    await writeFile(filename, sample.xml ?? '<BrandingOptions>' + Object.entries(options).filter(([, value]) => value != null)
      .map(([key, value]) => `<${key}>${escapeXml(String(value))}</${key}>`).join('') + '</BrandingOptions>');
    for (const [name, bytes] of Object.entries(sample.files ?? {})) {
      const target = path.join(dataPath, name); await writeFile(target, Buffer.from(bytes, 'base64'));
      await utimes(target, new Date('2024-06-02T12:34:56Z'), new Date('2024-06-02T12:34:56Z'));
    }
    if (sample.directoryFile) await mkdir(path.join(dataPath, sample.directoryFile));
    if (sample.readOnlyConfig) await chmod(filename, 0o444);
    if (sample.readOnlyFile) await chmod(path.join(dataPath, sample.readOnlyFile), 0o444);
    if (sample.missingData) { assert.equal(path.dirname(dataPath), directory); await rm(dataPath, { recursive: true }); }
    if (sample.directoryConfig) { await rm(filename); await mkdir(filename); }
    const calls: Array<{ phase: string; options: unknown; } | { formats: string[]; phase: string; path: unknown; dateModified: unknown; Quality: unknown; }> = [], errors = [], store = new BrandingConfigurationStore({ configurationDirectoryPath: configPath, onError: error => errors.push(error) });
    await store.initialize();
    for (const [event, phase] of [['updating', 'configuration-updating'], ['updated', 'configuration-updated']] as const) store.on(event, (options: unknown) => calls.push({ phase, options }));
    const processor = { async process(options: Parameters<ImageService['processor']['process']>[0]) {
      calls.push({ phase: 'image', path: options.image.Path, dateModified: options.image.DateModified, Quality: options.Quality,
        ...Object.fromEntries(['Width', 'Height', 'MaxWidth', 'MaxHeight', 'FillWidth', 'FillHeight', 'Blur', 'BackgroundColor', 'ForegroundLayer'].map(key => [key, fixtureField(options, key) ?? null] as const)),
        formats: requireFixture(options.SupportedOutputFormats, 'branding output formats').map(String) });
      return { original: true as const, path: fixtureString(options.image, 'Path'), mimeType: 'image/png', dateModified: MIN_DATE };
    } };
    // The recording's read-only delete is a Windows access-denied control.
    // POSIX directory permissions otherwise allow unlinking a read-only file.
    const fileSystem = sample.readOnlyFile ? new Proxy(testFileSystem, { get(target, name) {
      if (name === 'unlink') return async (filename: string) => {
        if (filename === path.join(dataPath, sample.readOnlyFile)) throw Object.assign(new Error('Controlled read-only delete failure.'), { code: 'EACCES' });
        return target.unlink(filename);
      };
      const value = Reflect.get(target, name); return typeof value === 'function' ? value.bind(target) : value;
    } }) : testFileSystem;
    const images = new ImageService(testDouble<NonNullable<ConstructorParameters<typeof ImageService>[0]>>({ fileSystem, processor: testDouble<import('../../src/images/processor.js').ImageProcessor>(processor) })), branding = new BrandingService({ fileSystem, configurationStore: store, images, dataPath });
    const isAdmin = sample.identity === 'admin';
    const auth = {
      IsAuthenticated: sample.identity != null && sample.identity !== 'anonymous',
      IsAdministrator: isAdmin,
      User: { Policy: { IsAdministrator: isAdmin, EnableRemoteAccess: true }, AccessSchedules: [] },
    };
    const authentication = new AuthenticationService({ store: testDouble<import('../../src/database/query-contracts.js').PostgresStore<import('../../src/users/device-contracts.js').DeviceDatabase>>({}), users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof AuthenticationService>[0]>["users"]>>({}), serverId: 'branding-fixture', isLocalNetwork: () => true });
    const principal = fixtureAuthentication(authentication, {}, auth);
    authentication.read = () => principal;
    authentication.authenticate = async () => principal;
    const application = await createTestApplication({ branding, authentication, configuration: { IsStartupWizardCompleted: true, UICulture: 'en-US' }, onError: error => errors.push(error) });
    await new Promise<void>(resolve => application.server.listen(0, '127.0.0.1', resolve));
    try {
      const actual = await rawHttp(`http://127.0.0.1:${listeningPort(application.server)}${sample.path}`, {
        method: sample.method, body: sample.body, headers: { Accept: sample.accept ?? 'application/json', ...sample.headers, ...(sample.contentType && { 'Content-Type': sample.contentType }) } });
      const expected = structuredClone(native!.results.find((value) => value.name === sample.name));
      if (sample.method === 'POST' && sample.path === '/Branding/Splashscreen' && sample.identity === 'admin'
        && expected!.status >= 404) {
        expected!.live.SplashscreenLocation = sample.initial?.SplashscreenLocation ?? null;
        if (expected!.disk) expected!.disk!.SplashscreenLocation = expected!.live.SplashscreenLocation;
        expected!.calls = [];
        expected!.files = sample.missingData ? [] : Object.entries(sample.files ?? {})
          .map(([name, bytes]) => ({ name, bytes })).sort((left, right) => left.name < right.name ? -1 : 1);
      }
      // The recorded process ran on Windows, independently of this test's host.
      const referenceDirectory = path.win32.join(proof.process.args[1], 'cases', sample.name);
      assert.equal(actual.status, expected!.status);
      const headers = Object.fromEntries(Object.keys(expected!.headers).map(name => [name, actual.headers[name]] as const));
      assert.deepEqual(imageHeaderProjection(headers), imageHeaderProjection(expected!.headers));
      assert.equal(actual.headers['transfermode.dlna.org'], undefined); assert.equal(actual.headers['realtimeinfo.dlna.org'], undefined);
      const camel = new MIMEType(expected!.headers['content-type'] ?? 'application/json').params.get('profile') === 'CamelCase';
      if (expected!.jsonBody != null) assert.deepEqual(
        projectBrandingHttpBody((parseLosslessJson(actual.bytes.toString('utf8')) as Record<string, unknown>), { status: actual.status, route: sample.path, root: directory, camel }),
        projectBrandingHttpBody((expected!.jsonBody as Parameters<typeof projectBrandingHttpBody>[0]), { status: expected!.status, route: sample.path, root: referenceDirectory, camel }));
      else assert.deepEqual(actual.bytes, Buffer.from(expected!.body, 'base64'));
      let disk: null | import('../../src/branding/configuration.js').BrandingOptions = null; try { disk = readBrandingOptions(await readFile(filename)); } catch { }
      const files: Array<{ name: string; bytes: string }> = [];
      for (const entry of await readdir(dataPath, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; }))
        if (entry.isFile()) files.push({ name: entry.name, bytes: (await readFile(path.join(dataPath, entry.name))).toString('base64') });
      files.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
      assert.deepEqual(projectBrandingFixtureState({ live: store.options, disk, calls, files }, directory),
        projectBrandingFixtureState({ live: expected!.live, disk: expected!.disk, calls: expected!.calls, files: expected!.files }, referenceDirectory));
    } finally {
      await branding.close(); await images.close(); await new Promise<Error | undefined>(resolve => application.server.close(resolve));
      if (sample.readOnlyConfig) await chmod(filename, 0o666);
      if (sample.readOnlyFile) await chmod(path.join(dataPath, sample.readOnlyFile), 0o666)
        .catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  });
});

test('oversized splashscreen uploads retain the configured image and reference', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'branding-oversize-'));
  const configPath = path.join(root, 'config'), old = path.join(root, 'splashscreen-upload.png');
  const store = new BrandingConfigurationStore({ configurationDirectoryPath: configPath });
  const branding = new BrandingService({ configurationStore: store, images: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof BrandingService>[0]>["images"]>>({}), dataPath: root, fileSystem: testFileSystem });
  t.after(async () => { await branding.close(); await rm(root, { recursive: true, force: true }); });
  await writeFile(old, 'previous image');
  await store.save({ SplashscreenLocation: old });
  function* streamedBody() {
    const chunk = Buffer.alloc(1024 * 1024, 65);
    for (let index = 0; index < 41; index++) yield chunk;
  }
  for (const [body, headers] of [[[], { 'content-length': String(43 * 1024 * 1024) }], [streamedBody(), {}]] as const) {
    const upload = Object.assign(Readable.from(body), { headers: { 'content-type': 'image/png', ...headers } });
    await assert.rejects(branding.upload(upload), { status: 413 });
    assert.equal(store.options!.SplashscreenLocation, old);
    assert.equal(readBrandingOptions(await readFile(store.filename!))!.SplashscreenLocation, old);
    assert.equal(await readFile(old, 'utf8'), 'previous image');
    assert.deepEqual((await readdir(root)).sort(), ['config', 'splashscreen-upload.png']);
  }
});
