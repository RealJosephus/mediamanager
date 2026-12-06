import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readNfoSaveXml } from '../../plugins/nfo/partial-xml.js';
import { rollingCredits } from '../../plugins/skip-segments/rolling-credits.js';
import { indexXmlTv } from '../../plugins/xmltv/reader.js';
import { TmdbClient } from '../../plugins/tmdb/client.js';
import { AListAdapter } from '../../plugins/alist/adapter.js';
import { resolveDependencyLicenseTexts } from '../../tools/release/license-texts.ts';
import { windowsBatchArguments } from '../../tools/owned-process.ts';
import { collectConnectionSecrets, redactMessage } from '../../tools/database/cli-common.ts';
import { normalizeLanguage } from '../../src/library/media-streams.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('readNfoSaveXml rejects out-of-range Unicode character references, null-prototypes attributes, and bounds nesting depth', () => {
  const outOfRange = readNfoSaveXml('<movie><title>&#x110000;bad</title></movie>');
  assert.ok(outOfRange.error);
  const ok = readNfoSaveXml('<movie id="1"><title>Ok</title></movie>');
  assert.equal(ok.error, null);
  assert.equal(Object.getPrototypeOf(ok.root!.attributes), null);
  const deep = '<a>'.repeat(600) + '</a>'.repeat(600);
  const deepResult = readNfoSaveXml(deep);
  assert.ok(deepResult.error);
});

test('rollingCredits handles non-multiple-of-32 widths safely without truncation errors', () => {
  const width = 50, height = 40, frames = 5;
  const pixels = new Uint8Array(width * height * frames + 7);
  const result = rollingCredits({ pixels, width, height, fps: 1 }, 0, 100000000n);
  assert.deepEqual(result, []);
});

test('XMLTV reader flattens nested documents iteratively and rejects excessive depth without stack overflow', () => {
  const xml = '<tv>' + '<a>'.repeat(200) + 'x' + '</a>'.repeat(200) + '</tv>';
  const index = indexXmlTv(xml);
  assert.equal(index.hasTvRoot, true);
  const excessive = '<tv>' + '<a>'.repeat(2500) + 'x' + '</a>'.repeat(2500) + '</tv>';
  assert.throws(() => indexXmlTv(excessive), error => failureProperty(error, 'name') === 'XmlError');
});

test('TmdbClient caches resolved configuration and reports the HTTP status and malformed error body', async () => {
  let configCalls = 0;
  const client = new TmdbClient({
    apiKey: 'test-key',
    fetch: async url => {
      const target = String(url);
      if (target.includes('/configuration')) {
        configCalls++;
        return new Response(JSON.stringify({
          images: { secure_base_url: 'https://image.tmdb.org/t/p/', base_url: 'http://image.tmdb.org/t/p/' },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{not-json', { status: 502, headers: { 'content-type': 'application/json' } });
    },
  });
  const a = await client.getClientConfiguration();
  const b = await client.getClientConfiguration();
  assert.equal(configCalls, 1);
  assert.equal(a, b);
  await assert.rejects(() => client.request('movie/1'), error => failureProperty(error, 'name') === 'TmdbHttpError' && failureProperty(error, 'status') === 502 && failureProperty(error, 'cause') instanceof SyntaxError);
  client.close();
});

test('AListAdapter rejects HTTPS-to-HTTP redirect downgrade and cloud metadata redirects', async () => {
  for (const location of ['http://cdn.example/video.mkv', 'https://169.254.169.254/latest/meta-data/']) {
    let calls = 0;
    const adapter = new AListAdapter({ baseUrl: 'https://alist.example/' }, {
      fetch: async url => {
        calls++;
        const target = String(url);
        if (target.includes('/api/fs/get')) {
          return new Response(JSON.stringify({ code: 200, data: { name: 'a.mkv', is_dir: false, size: 10, raw_url: 'https://alist.example/raw/a.mkv' } }), { status: 200 });
        }
        return new Response(null, { status: 302, headers: { location } });
      },
    });
    await assert.rejects(() => adapter.openRead('/a.mkv'), { code: 'invalid-response' });
    assert.equal(calls, 2);
    await adapter.close();
  }
});

test('resolveDependencyLicenseTexts fails closed on unknown SPDX expressions and verifies WITH exceptions', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-spdx-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'tools/release/license-materials'), { recursive: true });
  await fs.writeFile(path.join(root, 'tools/release/license-materials/index.json'), JSON.stringify({
    documents: [], packages: [], standardLicenses: {},
  }));
  await fs.writeFile(path.join(root, 'LICENSE.txt'), 'Apache License, Version 2.0');
  const unknownPkg = { path: 'node_modules/x', name: 'x', version: '1.0.0', license: 'UNKNOWN-1.0 AND MIT', licenses: ['LICENSE.txt'], licenseTexts: ['LICENSE.txt'], distribution: {} };
  const withMissingException = { path: 'node_modules/y', name: 'y', version: '1.0.0', license: 'Apache-2.0 WITH LLVM-exception', licenses: ['LICENSE.txt'], licenseTexts: ['LICENSE.txt'], distribution: {} };
  const malformed = ['MIT OR', '(MIT OR)', ') MIT', 'MIT AND', 'MIT Apache-2.0', '(MIT) Apache-2.0', 'MIT WITH']
    .map((license, index) => ({ ...unknownPkg, path: `node_modules/malformed-${index}`, license }));
  const unavailable = await resolveDependencyLicenseTexts(root, [unknownPkg, withMissingException, ...malformed], new Map());
  assert.deepEqual(unavailable, ['node_modules/x', 'node_modules/y', ...malformed.map(pkg => pkg.path)]);
});

test('collectConnectionSecrets redacts query passwords and escaped libpq passwords', () => {
  const url = "postgresql://user:p%40ss@db.local/app?password=querySecret123";
  const secrets = collectConnectionSecrets(['--postgres-url', url, '--admin-password-env', 'ADMIN_PW'], {
    ADMIN_PW: 'adminSecret!',
    PGPASSWORD: "libpq'escaped",
  });
  const redacted = redactMessage(`failed with p@ss querySecret123 adminSecret! libpq'escaped`, secrets);
  assert.equal(redacted.includes('p@ss'), false);
  assert.equal(redacted.includes('querySecret123'), false);
  assert.equal(redacted.includes('adminSecret!'), false);
  assert.equal(redacted.includes("libpq'escaped"), false);
});

test('media-streams reads shared core iso6392.txt table cleanly', () => {
  const codes = normalizeLanguage('eng');
  assert.ok(codes.includes('eng'));
});

test('Windows batch invocations keep every spaced path inside the command boundary', () => {
  const entry = String.raw`C:\Program Files\SDK\emcc.bat`;
  const src = String.raw`C:\Build Input\code.c`, dst = String.raw`C:\Build Output\code.mjs`;
  assert.deepEqual(windowsBatchArguments(entry, [src, '-o', dst, '-sEXPORTED_FUNCTIONS=_malloc,_free']),
    ['/d', '/v:off', '/s', '/c', `""${entry}" "${src}" "-o" "${dst}" "-sEXPORTED_FUNCTIONS=_malloc,_free""`]);
});
