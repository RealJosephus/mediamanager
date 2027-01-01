import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createMetadataHttpFixture } from '../helpers/metadata-http-fixture.ts';
import { startActualWebDav } from '../storage/helpers/actual-webdav.ts';

export const requiredValidationServices = ['postgres', 'webdav'];

test('a provider login rejection preserves the administrator session and leaves no library connection', async t => {
  const service = await startActualWebDav();
  t.after(() => service.stop());
  const { request } = await createMetadataHttpFixture(t);
  const route = '/Storage/Management';
  const before = (await request(route)).body;
  const identityRoot = '/remote-library';
  const add = (password: string, baseUrl = service.baseUrl) => request(route, { method: 'POST', body: {
    action: 'create-library-source', revision: before.revision, id: 'remote-library', type: 'webdav',
    values: { baseUrl, username: service.username }, secrets: { password }, permissions: [],
    identityRoot, style: 'posix', caseSensitive: true, returnAccess: 'Keep this folder mounted.',
  } });
  const denied = await add(randomUUID());
  assert.equal(denied.status, 422);
  assert.deepEqual(denied.body, { status: 422, title: 'Folder validation failed', code: 'storage_login' });
  assert.equal(denied.headers.get('www-authenticate'), null);
  assert.match(denied.headers.get('cache-control') ?? '', /no-store/);
  assert.deepEqual((await request(route)).body, before);
  const absent = await add(service.password, service.baseUrl + 'missing/');
  assert.equal(absent.status, 422);
  assert.deepEqual(absent.body, { status: 422, title: 'Folder validation failed', code: 'storage_path' });
  assert.deepEqual((await request(route)).body, before);
  await writeFile(path.join(service.media, 'clip.webm'), 'readable');
  const saved = await add(service.password);
  assert.equal(saved.status, 200);
  assert.notEqual(saved.body.revision, before.revision);
  assert.ok(!JSON.stringify(saved.body).includes(service.password));
  const mounted = saved.body.mounts.find((row: { identityRoot: string }) => row.identityRoot === identityRoot);
  assert.deepEqual(mounted?.writes, []);
  const listing = await request('/Environment/DirectoryContents?path=' + encodeURIComponent(identityRoot) +
    '&includeFiles=true&includeDirectories=true&purpose=library');
  assert.equal(listing.status, 200);
  assert.ok(listing.body.some((entry: { Name: string }) => entry.Name === 'clip.webm'));
});
