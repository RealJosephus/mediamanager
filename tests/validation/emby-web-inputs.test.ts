import test, { type TestContext } from 'node:test';
import { isJsonObject } from '../../tools/validation/json-object.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { captureHostedEmbyWeb, type HostedRequest } from '../../tools/ci/fetch-emby-web.ts';
import { embyWebInputs } from '../../tools/validation/emby-web-inputs.ts';

async function fixture(t: TestContext) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-hosted-emby-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const output = path.join(temporary, 'mediamanager-emby-web');
  const environment = { GITHUB_ACTIONS: 'true', RUNNER_TEMP: temporary, GITHUB_ENV: path.join(temporary, 'env'),
    GITHUB_REPOSITORY: 'owner/repository', GITHUB_SHA: 'candidate', GITHUB_RUN_ID: 'job', GITHUB_RUN_ATTEMPT: '1',
    MEDIAMANAGER_EMBY_WEB_INPUT_ROOT: output, MEDIAMANAGER_EMBY_WEB_ROOT: path.join(output, 'runtime') };
  const receipt = path.join(output, 'receipts', 'input-receipt.json');
  return { environment, receipt };
}

function publication(version: string, extra = false, app?: string) {
  const catalog = new Map([['app.js', app ?? (extra ? "const plugins = ['./modules/reader/plugin.js'];" : 'const plugins = [];')]]);
  if (extra) catalog.set('chunks/latest.js', 'const latest = true;');
  const checksums = [...catalog].map(([name, content]) => [name, createHash('md5').update(content).digest('hex')]);
  return new Map([...catalog,
    ['index.html', `<link rel='manifest' href='ui/client.webmanifest'><script data-appversion="${version}" src="bootstrap.js?v=${version}"></script>`],
    ['serviceworker.js', `const precacheConfig = ${JSON.stringify(checksums)};`],
    ['bootstrap.js', 'const boot = true;'],
    ['ui/client.webmanifest', '{"icons":[{"src":"icon.png"}]}'],
    ['ui/icon.png', 'icon'],
    ['modules/reader/plugin.js', 'const plugin = true;'],
  ]);
}

function hostedRequest(assets: ReadonlyMap<string, string>, replace: (name: string, count: number) => string | undefined = () => undefined) {
  const requests: string[] = [];
  const request: HostedRequest = async (input, options) => {
    const url = new URL(input);
    requests.push(url.href);
    if (url.hostname === 'www.gstatic.com') {
      const response = new Response('Cast');
      Object.defineProperty(response, 'url', { value: url.href });
      return response;
    }
    assert.equal(url.origin, 'https://app.emby.media');
    assert.equal(options.cache, 'no-store');
    const name = url.pathname.slice(1), count = requests.filter(item => item === url.href).length;
    const body = replace(name, count) ?? assets.get(name);
    assert.notEqual(body, undefined, `Unexpected request: ${url.href}`);
    return new Response(body);
  };
  return { request, requests };
}

test('hosted Emby binds the dashboard editor omitted by the worker to its same-run resource manifest', async t => {
  const { environment, receipt } = await fixture(t);
  const assets = publication('27.1.0');
  const source = 'transcoding/codeceditor.js', module = 'modules/genericedit/genericedit.js';
  const view = 'modules/viewmanager/viewmanager.js', player = 'modules/htmlvideoplayer/plugin.js';
  const root = 'bower_components/javascriptsubtitlesoctopus/dist/';
  const subtitles = ['subtitles-octopus.js', 'subtitles-octopus-worker.js', 'default.woff2',
    'subtitles-octopus-worker.wasm'].map(file => root + file);
  const entries = [[source, 'define(["./../' + module + '"])'], ['modules/common/arrayhelper.js', 'define([])'],
    [player, 'Emby.importModule("./' + subtitles[0] + '");const workerUrl = "/' + subtitles[1] + '"'],
    [view, 'Emby.importModule("./legacy/dashboard.js");require(["css!legacy/dashboard.css"])']];
  const catalog = entries.map(([name, body]) => [name, createHash('md5').update(body).digest('hex')]);
  assets.set('serviceworker.js', 'const precacheConfig = ' + JSON.stringify(catalog) + ';');
  for (const [name, body] of entries) assets.set(name, body);
  assets.set(subtitles[0], 'self.fallbackFont = "default.woff2"');
  assets.set(subtitles[1], 'const wasm = "subtitles-octopus-worker.wasm"');
  assets.set(subtitles[2], 'font');
  assets.set(subtitles[3], 'wasm');
  assets.set(module, 'define(["./../common/arrayhelper.js","https://example.invalid/unrelated.js"]);' +
    'require(["css!legacy/dashboard.css","css!modules/genericedit/genericedit.css"]);');
  assets.set('legacy/dashboard.css', '.dashboard{}');
  assets.set('legacy/dashboard.js', 'define([])');
  assets.set('modules/genericedit/genericedit.css', '.editor{}');
  const { request, requests } = hostedRequest(assets);
  await captureHostedEmbyWeb(environment, request);
  const supplied = await embyWebInputs(environment);
  const resources = [module, 'modules/common/arrayhelper.js', 'legacy/dashboard.css', 'modules/genericedit/genericedit.css'];
  assert.deepEqual(supplied.receipt.editorModules, { source, resources });
  assert.deepEqual(supplied.receipt.pluginModules, { source: view, resources: ['legacy/dashboard.js', 'legacy/dashboard.css'] });
  assert.deepEqual(supplied.receipt.subtitleModules, { source: player, resources: subtitles });
  await writeFile(receipt, JSON.stringify({ ...supplied.receipt, subtitleModules: { source: player, resources: ['absent.wasm'] } }));
  await assert.rejects(embyWebInputs(environment), /subtitle dependencies are incomplete/u);
  for (const dependency of resources) {
    assert.equal(requests.filter(url => url === 'https://app.emby.media/' + dependency).length, 1);
  }
  await writeFile(receipt, JSON.stringify({ ...supplied.receipt, editorModules: { source, resources: ['missing.css'] } }));
  await assert.rejects(embyWebInputs(environment), /editor dependencies are incomplete/u);
  await writeFile(receipt, JSON.stringify(supplied.receipt));
  await writeFile(path.join(supplied.runtime, module), 'changed');
  await assert.rejects(embyWebInputs(environment), /missing or changed/u);
});

test('hosted Emby binds the HLS player loaded on demand outside the worker catalog', async t => {
  const { environment, receipt } = await fixture(t);
  const assets = publication('27.1.0');
  const source = 'modules/htmlvideoplayer/basehtmlplayer.js', script = 'modules/hlsjs/hls.js';
  const code = 'Emby.importModule("./' + script + '"); Emby.importModule( \'./' + script + '\' );' +
    'Emby.importModule("https://example.invalid/modules/hlsjs/foreign.js");';
  assets.set('serviceworker.js', 'const precacheConfig = ' + JSON.stringify([[source, createHash('md5').update(code).digest('hex')]]) + ';');
  assets.set(source, code);
  assets.set(script, 'export default class Hls {}');
  const { request, requests } = hostedRequest(assets);
  await captureHostedEmbyWeb(environment, request);
  const supplied = await embyWebInputs(environment);
  assert.deepEqual(supplied.receipt.hlsModules, { source, resources: [script] });
  assert.deepEqual(requests.filter(url => url.includes('/hlsjs/')), ['https://app.emby.media/' + script]);
  await writeFile(receipt, JSON.stringify({ ...supplied.receipt, hlsModules: { source, resources: [] } }));
  await assert.rejects(embyWebInputs(environment), /HLS dependencies differ/u);
  await writeFile(receipt, JSON.stringify(supplied.receipt));
  await writeFile(path.join(supplied.runtime, script), 'changed');
  await assert.rejects(embyWebInputs(environment), /missing or changed/u);
});

test('hosted Emby freezes registered wizard pages, shared list markup and controller styles outside the worker', async t => {
  const { environment, receipt } = await fixture(t);
  const assets = publication('26.0.60', false, [
    'router.addRoute({path:"/wizard/wizarduser.html",controller:"wizard/wizarduserpage.js"})',
    'router.addRoute({path:"/wizard/wizardlibrary.html",contentPath:"/list/list.html",controller:"wizard/wizardlibrary.js"})',
    'router.addRoute({path:"https://other.invalid/wizard/foreign.html"})',
  ].join(';'));
  assets.set('wizard/wizarduser.html', '<form></form>');
  assets.set('wizard/wizarduserpage.js', 'require(["css!wizard/wizard.css"])');
  assets.set('wizard/wizard.css', 'form{}');
  assets.set('list/list.html', '<div></div>');
  assets.set('wizard/wizardlibrary.js', 'define([])');
  const { request, requests } = hostedRequest(assets);
  await captureHostedEmbyWeb(environment, request);
  const supplied = await embyWebInputs(environment);
  const resources = ['wizard/wizarduser.html', 'wizard/wizarduserpage.js', 'wizard/wizard.css', 'list/list.html', 'wizard/wizardlibrary.js'];
  assert.deepEqual(supplied.receipt.wizardModules, { source: 'app.js', resources });
  for (const resource of resources) assert.equal(requests.filter(url => url === 'https://app.emby.media/' + resource).length, 1);
  await writeFile(receipt, JSON.stringify({ ...supplied.receipt, wizardModules: { source: 'app.js', resources: ['missing.html'] } }));
  await assert.rejects(embyWebInputs(environment), /wizard dependencies are incomplete/u);
});

test('hosted Emby captures the current entry, catalog and linked resources on each run', async t => {
  for (const [version, extra] of [['27.1.0', false], ['28.0.5', true]] as const) {
    const { environment, receipt } = await fixture(t);
    const { request, requests } = hostedRequest(publication(version, extra));
    await captureHostedEmbyWeb(environment, request);
    const supplied = await embyWebInputs(environment);
    assert.equal(supplied.receipt.version, version);
    assert.equal(supplied.receipt.catalogEntries, extra ? 2 : 1);
    assert.ok(isJsonObject(supplied.receipt.bootstrapModules));
    assert.deepEqual(supplied.receipt.bootstrapModules.resources, extra ? ['modules/reader/plugin.js'] : []);
    const declarations = await readFile(environment.GITHUB_ENV, 'utf8');
    assert.equal(declarations, `MEDIAMANAGER_EMBY_WEB_ROOT=${supplied.runtime}\nMEDIAMANAGER_EMBY_WEB_INPUT_ROOT=${supplied.root}\n`);
    assert.ok(requests.includes(`https://app.emby.media/bootstrap.js?v=${version}`));
    assert.ok(requests.includes('https://app.emby.media/ui/icon.png'));
    assert.equal(requests.includes('https://app.emby.media/modules/reader/plugin.js'), extra);
    assert.deepEqual(requests.filter(url => /\/(?:index\.html|serviceworker\.js)(?:$|\?)/u.test(url)),
      ['index.html', 'serviceworker.js', 'index.html', 'serviceworker.js'].map(name => `https://app.emby.media/${name}`));

    const manifest = supplied.receipt.runtimeManifest;
    assert.ok(isJsonObject(manifest));
    await writeFile(receipt, JSON.stringify({ ...supplied.receipt, runtimeManifest: { ...manifest, sha256: [manifest.sha256] } }));
    await assert.rejects(embyWebInputs(environment), /manifest binding is missing/u);
    await writeFile(receipt, JSON.stringify({ ...supplied.receipt, version: 'different' }));
    await assert.rejects(embyWebInputs(environment), /captured Emby Web version differs/u);
  }
});

test('hosted Emby rejects entry or worker changes before publishing the inputs', async t => {
  const assets = publication('29.0.0');
  for (const changed of ['index.html', 'serviceworker.js']) {
    const { environment, receipt } = await fixture(t);
    const { request } = hostedRequest(assets, (name, count) => name === changed && count === 2 ? assets.get(name) + '\n' : undefined);
    await assert.rejects(captureHostedEmbyWeb(environment, request), new RegExp(`${changed} changed during capture`, 'u'));
    await assert.rejects(readFile(environment.GITHUB_ENV), { code: 'ENOENT' });
    const report = JSON.parse(await readFile(receipt, 'utf8'));
    assert.equal(report.status, 'failed');
    assert.equal(report.version, '29.0.0');
  }
});

test('hosted Emby cancels oversized client and external resources before reading the rest', async t => {
  const assets = publication('29.0.0');
  const chunk = new Uint8Array(1024 * 1024);
  for (const [resource, limit] of [
    ['https://app.emby.media/index.html', 64],
    ['https://www.gstatic.com/cv/js/sender/v1/cast_sender.js', 8],
  ] as const) {
    const { environment, receipt } = await fixture(t);
    const { request } = hostedRequest(assets);
    let chunksRead = 0, cancelled = false;
    const body = new ReadableStream({
      pull(controller) {
        if (chunksRead === limit + 2) { controller.close(); return; }
        chunksRead++;
        controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    await assert.rejects(captureHostedEmbyWeb(environment, (url, options) => {
      if (String(url) !== resource) return request(url, options);
      const response = new Response(body);
      Object.defineProperty(response, 'url', { value: resource });
      return response;
    }), /exceeds the size limit/u);
    assert.equal(chunksRead, limit + 1);
    assert.equal(cancelled, true);
    await assert.rejects(readFile(environment.GITHUB_ENV), { code: 'ENOENT' });
    assert.equal(JSON.parse(await readFile(receipt, 'utf8')).status, 'failed');
  }
});
