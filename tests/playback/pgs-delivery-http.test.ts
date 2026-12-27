import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { probeStreamRow } from '../../src/library/probe-service.js';
import { idKey } from '../../src/library/records.js';
import { validationExecutable } from '../../tools/validation/paths.ts';
import { createMetadataHttpFixture, metadataMovieId } from '../helpers/metadata-http-fixture.ts';
import reference from './fixtures/graphical-subtitle-reference.json' with { type: 'json' };

export const requiredValidationServices = ['postgres'];

test('formatted PGS routes stream the selected SUP byte range and retain embedded PGS delivery', async t => {
  const { runtime, database, request, filename } = await createMetadataHttpFixture(t);
  const media = path.join(path.dirname(filename), 'captions.mkv'), sidecar = path.join(path.dirname(filename), 'captions.sup');
  const sample = reference.sources.find(entry => entry.name === 'pgs.mks');
  assert.ok(sample != null);
  await writeFile(media, Buffer.from(sample.media, 'base64'));
  execFileSync(validationExecutable('ffmpeg'), ['-nostdin', '-v', 'error', '-i', media, '-map', '0:s:0', '-c', 'copy', '-f', 'sup', sidecar], { windowsHide: true });
  const expected = await readFile(sidecar);
  assert.ok(sample != null);
  const output = reference.outputs.find(entry => entry.source === sample.name);
  assert.ok(output?.native, sample.name);
  const native = output.native;
  assert.equal(expected.length, native.byteLength);
  assert.equal(createHash('sha256').update(expected).digest('hex'), native.sha256);
  await database.update('BaseItems', { Id: metadataMovieId }, { Path: media });
  for (const stream of [{ Index: 0, IsExternal: false }, { Index: 1, IsExternal: true, Path: sidecar }]) {
    await database.insert('MediaStreamInfos', probeStreamRow(metadataMovieId, {
      Type: 'Subtitle', Codec: 'PGSSUB', IsTextSubtitleStream: false, SupportsExternalStream: true, ...stream,
    }));
  }

  // The public view forwards openResponse through a generation-pinned reader.
  // Observe the underlying handles, including their real close callbacks.
  const generation = runtime.storage.retainGeneration();
  const files = generation.mediaFileSystem, vfs = files.vfs, accessPath = files.accessPath(sidecar);
  generation.close();
  const openResponse = vfs.openResponse.bind(vfs), readers: unknown[] = [];
  t.mock.method(vfs, 'openResponse', async (location: string, options: Parameters<typeof openResponse>[1]) => {
    const handle = await openResponse(location, options);
    if (location !== accessPath) return handle;
    const reader = { length: Number(handle.contentLength), closed: false };
    readers.push(reader);
    return { ...handle, close: async () => { await handle.close(); reader.closed = true; } };
  });

  const id = idKey(metadataMovieId), route = `/Videos/${id}/${id}/Subtitles/`;
  for (const format of ['pgssub', 'sup']) {
    const external = route + '1/Stream.' + format;
    const full = await request(external);
    assert.equal(full.status, 200);
    assert.equal(full.contentType, 'application/octet-stream');
    assert.deepEqual(full.bytes, expected);
    const partial = await request(external, { headers: { Range: 'bytes=8-31' } });
    assert.equal(partial.status, 206);
    assert.equal(partial.contentType, full.contentType);
    assert.equal(partial.headers.get('content-range'), `bytes 8-31/${expected.length}`);
    assert.equal(partial.headers.get('content-length'), '24');
    assert.deepEqual(partial.bytes, expected.subarray(8, 32));
    const embedded = await request(route + '0/Stream.' + format);
    assert.equal(embedded.status, 200);
    assert.equal(embedded.contentType, full.contentType);
    assert.deepEqual(embedded.bytes, expected);
    assert.equal(embedded.headers.get('accept-ranges'), 'bytes');
    const tag = embedded.headers.get('etag');
    assert.equal(tag, '"' + native.sha256 + '"');
    const path = route + '0/Stream.' + format;
    const slices = await Promise.all(['bytes=0-7', 'bytes=8-31', 'bytes=32-'].map(Range =>
      request(path, { headers: { Range, 'If-Range': tag!, Origin: 'https://player.example' } })));
    for (const [index, response] of slices.entries()) {
      assert.equal(response.status, 206);
      assert.equal(response.contentType, full.contentType);
      assert.equal(response.headers.get('etag'), tag);
      assert.equal(response.headers.get('content-length'), String(response.bytes.length));
      assert.equal(response.headers.get('content-range'), 'bytes ' + ['0-7', '8-31', '32-' + (expected.length - 1)][index] + '/' + expected.length);
      assert.match(response.headers.get('access-control-expose-headers') ?? '', /Content-Range, Accept-Ranges, Content-Length, ETag/i);
    }
    assert.deepEqual(Buffer.concat(slices.map(slice => slice.bytes)), expected);
    for (const Range of ['bytes=-0', 'bytes=' + expected.length + '-']) {
      const empty = await request(path, { headers: { Range } });
      assert.equal(empty.status, 416);
      assert.equal(empty.bytes.length, 0);
      assert.equal(empty.headers.get('content-range'), 'bytes */' + expected.length);
    }
    for (const validator of ['"changed"', 'W/' + tag]) {
      const stale = await request(path, { headers: { Range: 'bytes=0-7', 'If-Range': validator } });
      assert.equal(stale.status, 200);
      assert.equal(stale.headers.has('content-range'), false);
      assert.deepEqual(stale.bytes, expected);
    }
    for (const Range of ['bytes=9-8', 'bytes=0-2,5-9', 'bytes=9223372036854775808-', 'bogus']) {
      const ignored = await request(path, { headers: { Range } });
      assert.equal(ignored.status, 200);
      assert.deepEqual(ignored.bytes, expected);
    }
    assert.equal((await request(path, { token: '', headers: { Range: 'bytes=1-2' } })).status, 401);
    t.diagnostic(JSON.stringify({ format, full: full.bytes.length, range: partial.headers.get('content-range'),
      rangeSha256: createHash('sha256').update(partial.bytes).digest('hex'), embedded: embedded.bytes.length }));
  }
  await runtime.drainRequests();
  assert.deepEqual(readers, [expected.length, 24, expected.length, 24].map(length => ({ length, closed: true })));
});
