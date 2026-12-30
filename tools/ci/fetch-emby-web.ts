import { isCliEntry } from '../cli-entry.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';
import { isJsonObject } from '../validation/json-object.ts';
import type { WebFile } from '../validation/web-file-manifest.ts';

interface HostedFile extends WebFile {
  url: string;
  contentType: string | null;
  declaredMd5?: string;
  actualMd5?: string;
}
export type HostedRequest = (url: string | URL, options: RequestInit) => Response | Promise<Response>;

interface CaptureProgress {
  builder?: WebFile;
  version?: string;
  catalogEntries?: number;
  bootstrapModules?: { source: string; resources: string[] };
  wizardModules?: { source: string; resources: string[] };
  editorModules?: { source: string; resources: string[] };
  pluginModules?: { source: string; resources: string[] };
  hlsModules?: { source: string; resources: string[] };
  subtitleModules?: { source: string; resources: string[] };
  externalResources?: (HostedFile & { resolvedUrl: string })[];
  finished?: string;
}


export const hostedEmbyOrigin = 'https://app.emby.media/';
export const hostedEmbyBasePlayer = 'modules/htmlvideoplayer/basehtmlplayer.js';

/** HLS is loaded for negotiated streams only and can be absent from precache. */
export function hostedEmbyHlsImports(code: string): string[] {
  const imports = code.matchAll(/\bEmby\.importModule\(\s*(["'])\.\/(modules\/hlsjs\/[\w.-]+\.js)\1\s*\)/gu);
  return [...new Set(Array.from(imports, match => match[2]))];
}

const builderPath = fileURLToPath(import.meta.url);
const hash = (bytes: Uint8Array, algorithm = 'sha256') => createHash(algorithm).update(bytes).digest('hex');

async function readResourceBytes(response: Response, limit: number, label: string) {
  if (!response.body) return Buffer.alloc(0);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    assert.ok(bytes <= limit, `${label} exceeds the size limit.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

export function hostedEmbyVersion(entry: Buffer) {
  const versions = new Set(Array.from(entry.toString('utf8').matchAll(/\sdata-appversion\s*=\s*(["'])([^"'<>]+)\1/giu),
    match => match[2].trim()));
  assert.ok(versions.size === 1 && !versions.has(''), 'The hosted Emby entry must declare its client version.');
  const [version] = versions;
  return version;
}

export function hostedEmbyCatalog(worker: Buffer): [string, string][] {
  const catalogs: [string, string][][] = [];
  function visit(node: unknown) {
    if (!isJsonObject(node)) return;
    if (node.type === 'VariableDeclarator' && isJsonObject(node.id) && node.id.name === 'precacheConfig') {
      assert.equal(catalogs.length, 0, 'The worker declares multiple precache catalogs.');
      assert.ok(isJsonObject(node.init) && node.init.type === 'ArrayExpression' && Array.isArray(node.init.elements));
      catalogs.push(node.init.elements.map((pair: unknown): [string, string] => {
        assert.ok(isJsonObject(pair) && pair.type === 'ArrayExpression' && Array.isArray(pair.elements));
        assert.equal(pair.elements.length, 2);
        const [relative, md5]: unknown[] = pair.elements;
        assert.ok(isJsonObject(relative) && relative.type === 'Literal' && typeof relative.value === 'string');
        assert.ok(isJsonObject(md5) && md5.type === 'Literal' && typeof md5.value === 'string');
        return [relative.value, md5.value];
      }));
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) for (const child of value) visit(child);
      else visit(value);
    }
  }
  visit(parse(worker.toString('utf8'), { ecmaVersion: 'latest' }));
  const [catalog] = catalogs;
  assert.ok(catalog?.length, 'The hosted Emby worker does not declare a resource catalog.');
  assert.equal(new Set(catalog.map(([relative]) => relative)).size, catalog.length, 'The hosted resource catalog lists a path twice.');
  for (const [, md5] of catalog) assert.match(md5, /^[a-f0-9]{32}$/iu);
  return catalog;
}

export function hostedEmbyMember(root: string, relative: unknown) {
  assert.ok(typeof relative === 'string' && relative && !/[<>:"\\|?*#%\u0000-\u001f]/u.test(relative)
    && !relative.split('/').some(part => !part || /[ .]$/u.test(part)
      || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu.test(part)), 'Invalid hosted Emby resource path.');
  return path.join(root, relative);
}

export async function captureHostedEmbyWeb(environment: NodeJS.ProcessEnv, request: HostedRequest = fetch) {
  assert.equal(environment.GITHUB_ACTIONS, 'true', 'Hosted Emby inputs must be frozen in GitHub Actions.');
  assert.ok(environment.RUNNER_TEMP && environment.GITHUB_ENV);
  const output = path.join(environment.RUNNER_TEMP, 'mediamanager-emby-web');
  const runtime = path.join(output, 'runtime');
  const external = path.join(output, 'external');
  const receipts = path.join(output, 'receipts');
  await mkdir(output); // Never replace a previously captured input.
  await mkdir(runtime);
  await mkdir(external);
  await mkdir(receipts);
  const files = new Map<string, HostedFile>(), origin = new URL(hostedEmbyOrigin).origin;
  const identity = { schemaVersion: 1, kind: 'emby-web', status: 'started', origin: hostedEmbyOrigin,
    repository: environment.GITHUB_REPOSITORY, commit: environment.GITHUB_SHA,
    runId: environment.GITHUB_RUN_ID, runAttempt: environment.GITHUB_RUN_ATTEMPT,
    started: new Date().toISOString(), clientInteractionValidated: false,
    provenance: 'Unmodified public hosted client resources, downloaded for isolated interoperability testing.',
    distribution: 'Client resources are not included in repository or published CI artifacts.' };

  const receipt: typeof identity & CaptureProgress = identity;

  async function download(url: URL) {
    const response = await request(url, { cache: 'no-store', signal: AbortSignal.timeout(60000), redirect: 'error' });
    assert.equal(response.status, 200, `Cannot download hosted client resource: ${url.pathname}`);
    const bytes = await readResourceBytes(response, 64 * 1024 * 1024, `Hosted client resource ${url.pathname}`);
    return { bytes, url: url.href, contentType: response.headers.get('content-type') };
  }

  async function capture(relative: string, declaredMd5: string | null = null, url = new URL(relative, hostedEmbyOrigin)) {
    const filename = hostedEmbyMember(runtime, relative);
    if (files.has(relative)) return readFile(filename);
    const downloaded = await download(url);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, downloaded.bytes, { flag: 'wx' });
    files.set(relative, { path: relative, url: downloaded.url, contentType: downloaded.contentType,
      bytes: downloaded.bytes.length, sha256: hash(downloaded.bytes),
      ...(declaredMd5 ? { declaredMd5, actualMd5: hash(downloaded.bytes, 'md5') } : {}) });
    return downloaded.bytes;
  }

  async function captureLinked(reference: string, base: string | URL = hostedEmbyOrigin) {
    const url = new URL(reference, base);
    if (url.origin === origin) return capture(decodeURIComponent(url.pathname.slice(1)) || 'index.html', null, url);
  }

  try {
    const builder = await readFile(builderPath);
    receipt.builder = { path: builderPath, bytes: builder.length, sha256: hash(builder) };
    const entry = await capture('index.html');
    receipt.version = hostedEmbyVersion(entry);
    const worker = await capture('serviceworker.js');
    const catalog = hostedEmbyCatalog(worker);
    receipt.catalogEntries = catalog.length;

    for (const [tag] of entry.toString('utf8').matchAll(/<(?:link|script)\b[^>]*>/giu)) {
      const reference = /\s(?:href|src)\s*=\s*(["'])([^"']+)\1/iu.exec(tag)?.[2];
      if (!reference) continue;
      const bytes = await captureLinked(reference);
      if (bytes && /\srel\s*=\s*(["'])manifest\1/iu.test(tag)) {
        const manifest: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        assert.ok(isJsonObject(manifest));
        const icons = manifest.icons ?? [];
        assert.ok(Array.isArray(icons));
        for (const icon of icons) {
          assert.ok(isJsonObject(icon) && typeof icon.src === 'string');
          await captureLinked(icon.src, new URL(reference, hostedEmbyOrigin));
        }
      }
    }

    for (const [relative, md5] of catalog) {
      const filename = hostedEmbyMember(runtime, relative);
      const existing = files.get(relative);
      if (existing) Object.assign(existing, { declaredMd5: md5, actualMd5: hash(await readFile(filename), 'md5') });
    }
    const queue = catalog.filter(([relative]) => !files.has(relative));
    // Limit simultaneous public-source requests. No downloaded script is executed.
    const downloads = await Promise.allSettled(Array.from({ length: 6 }, async () => {
      for (let item = queue.shift(); item; item = queue.shift()) await capture(...item);
    }));
    const failed = downloads.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;

    // The app can load browser plugins at startup that its worker omits.
    if (files.has('app.js')) {
      const app = await readFile(hostedEmbyMember(runtime, 'app.js'), 'utf8');
      const paths = new Set(Array.from(app.matchAll(/(["'])\.\/(modules\/[^"'\\]+\/plugin\.js)\1/gu), match => match[2]));
      const resources = [...paths].filter(relative => !files.has(relative));
      for (const relative of resources) await capture(relative);
      receipt.bootstrapModules = { source: 'app.js', resources };

      // Hosted clients register server setup routes outside their offline
      // catalog. The library step uses the shared list template. Bind the real
      // route and controller bytes even when their basenames differ.
      const wizard = new Set<string>();
      for (const [route] of app.matchAll(/\.addRoute\(\s*\{[^{}]*\}/gu)) {
        const page = /\bpath\s*:\s*["']\/(wizard\/[\w-]+\.html)["']/u.exec(route)?.[1];
        if (!page) continue;
        const shared = /\bcontentPath\s*:\s*["']\/(list\/list\.html)["']/u.exec(route)?.[1];
        const controller = /\bcontroller\s*:\s*["'](wizard\/[\w-]+\.js)["']/u.exec(route)?.[1];
        assert.ok(controller, 'Hosted wizard route has no local controller.');
        wizard.add(shared ?? page);
        wizard.add(controller);
        const code = (await capture(controller)).toString('utf8');
        if (code.includes('css!wizard/wizard.css')) wizard.add('wizard/wizard.css');
      }
      if (wizard.size) {
        for (const relative of wizard) await capture(relative);
        receipt.wizardModules = { source: 'app.js', resources: [...wizard] };
      }
    }

    // The hosted dashboard also loads dependencies omitted from precacheConfig.
    // Follow only known same-origin editor imports and never execute client code here.
    const editorPath = 'modules/genericedit/genericedit.js';
    for (const source of ['transcoding/codeceditor.js', 'transcoding/tonemappingtab.js']) {
      if (!files.has(source)) continue;
      const code = await readFile(hostedEmbyMember(runtime, source), 'utf8');
      if (!code.includes('/' + editorPath)) continue;
      const editor = (await capture(editorPath)).toString('utf8');
      const resources = [editorPath];
      for (const [reference, relative] of [
        ['../common/arrayhelper.js', 'modules/common/arrayhelper.js'],
        ['css!legacy/dashboard.css', 'legacy/dashboard.css'],
        ['css!modules/genericedit/genericedit.css', 'modules/genericedit/genericedit.css'],
      ]) {
        if (!editor.includes(reference)) continue;
        await capture(relative);
        resources.push(relative);
      }
      receipt.editorModules = { source, resources };
      break;
    }

    const viewManager = 'modules/viewmanager/viewmanager.js';
    if (files.has(viewManager)) {
      const code = await readFile(hostedEmbyMember(runtime, viewManager), 'utf8');
      const resources = ['legacy/dashboard.js', 'legacy/dashboard.css'].filter(resource => code.includes(resource));
      for (const resource of resources) await capture(resource);
      receipt.pluginModules = { source: viewManager, resources };
    }

    if (files.has(hostedEmbyBasePlayer)) {
      const code = await readFile(hostedEmbyMember(runtime, hostedEmbyBasePlayer), 'utf8');
      const resources = hostedEmbyHlsImports(code);
      for (const resource of resources) await capture(resource);
      receipt.hlsModules = { source: hostedEmbyBasePlayer, resources };
    }

    // ASS rendering is loaded on demand, outside the offline catalog. Trace
    // the dependencies used by the Chromium WebAssembly worker from the
    // actual player scripts. Never inject our own renderer into the client.
    const videoPlayer = 'modules/htmlvideoplayer/plugin.js';
    if (files.has(videoPlayer)) {
      const code = await readFile(hostedEmbyMember(runtime, videoPlayer), 'utf8');
      const root = 'bower_components/javascriptsubtitlesoctopus/dist/';
      const renderer = root + 'subtitles-octopus.js', worker = root + 'subtitles-octopus-worker.js';
      if (code.includes(renderer) && code.includes(worker)) {
        const resources = [renderer, worker];
        const library = (await capture(renderer)).toString('utf8');
        const executor = (await capture(worker)).toString('utf8');
        if (library.includes('default.woff2')) resources.push(root + 'default.woff2');
        if (executor.includes('subtitles-octopus-worker.wasm')) resources.push(root + 'subtitles-octopus-worker.wasm');
        for (const relative of resources.slice(2)) await capture(relative);
        receipt.subtitleModules = { source: videoPlayer, resources };
      }
    }

    // Freeze the Cast scripts used by the fixed Chromium browser. The real
    // browser still makes the external requests and verifies the response bytes.
    receipt.externalResources = [];
    for (const [index, url] of [
      'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js',
      'https://www.gstatic.com/eureka/clank/156/cast_sender.js',
    ].entries()) {
      const response = await request(url, { signal: AbortSignal.timeout(60000) });
      assert.equal(response.status, 200, `Cannot capture external client script: ${url}`);
      const resolvedUrl = new URL(response.url);
      assert.equal(resolvedUrl.protocol, 'https:');
      assert.equal(resolvedUrl.hostname, 'www.gstatic.com');
      const bytes = await readResourceBytes(response, 8 * 1024 * 1024, `External client script ${url}`);
      const relative = `external/${index}.js`;
      await writeFile(path.join(output, relative), bytes, { flag: 'wx' });
      receipt.externalResources.push({ path: relative, url, resolvedUrl: response.url,
        bytes: bytes.length, sha256: hash(bytes), contentType: response.headers.get('content-type') });
    }

    for (const [relative, bytes] of [['index.html', entry], ['serviceworker.js', worker]] as const) {
      const current = await download(new URL(relative, hostedEmbyOrigin));
      assert.equal(hash(current.bytes), hash(bytes), `Hosted Emby ${relative} changed during capture. Start a fresh run.`);
    }
    const runtimeManifest = { files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)) };
    const manifestBytes = Buffer.from(JSON.stringify(runtimeManifest, null, 2) + '\n');
    await writeFile(path.join(receipts, 'runtime-manifest.json'), manifestBytes, { flag: 'wx' });
    Object.assign(receipt, { status: 'succeeded', entryAndCatalogUnchanged: true,
      runtimeManifest: { path: 'receipts/runtime-manifest.json', bytes: manifestBytes.length, sha256: hash(manifestBytes) },
      declaredChecksumDifferences: runtimeManifest.files.filter(file => file.declaredMd5 && file.declaredMd5.toLowerCase() !== file.actualMd5)
        .map(file => ({ path: file.path, declaredMd5: file.declaredMd5, actualMd5: file.actualMd5 })),
      checksumMeaning: 'Worker checksums are retained as published metadata; actual SHA-256 binds served bytes, including hosted entry substitutions.' });
    await appendFile(environment.GITHUB_ENV, `MEDIAMANAGER_EMBY_WEB_ROOT=${runtime}\nMEDIAMANAGER_EMBY_WEB_INPUT_ROOT=${output}\n`);
  } catch (error) {
    Object.assign(receipt, { status: 'failed', failure: { name: error instanceof Error ? error.name : 'Error', message: error instanceof Error ? error.message : String(error) } });
    throw error;
  } finally {
    receipt.finished = new Date().toISOString();
    await writeFile(path.join(receipts, 'input-receipt.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
  }
}

if (isCliEntry(import.meta)) {
  await captureHostedEmbyWeb(process.env);
}
