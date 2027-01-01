import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createMetadataHttpFixture } from '../helpers/metadata-http-fixture.ts';

export const requiredValidationServices = ['postgres'];

test('a missing local folder reports the provider error without creating a connection or returning a host path', async t => {
  const { request } = await createMetadataHttpFixture(t);
  const route = '/Storage/Management', root = path.join(await realpath(tmpdir()), randomUUID());
  const before = (await request(route)).body;
  const result = await request(route, { method: 'POST', body: { action: 'create-library-source', revision: before.revision,
    type: 'local', id: 'preview', values: { root, createRoot: false, writable: false }, secrets: {}, permissions: [],
    identityRoot: '/preview', style: 'posix', caseSensitive: true, returnAccess: 'Keep this folder mounted.' } });
  assert.equal(result.status, 422);
  assert.deepEqual(result.body, { status: 422, title: 'Folder validation failed', code: 'storage_path' });
  assert.deepEqual((await request(route)).body, before);
});

test('storage connection edits use one revision, protect secrets in every administrative response and guard changes of destination', async t => {
  const { runtime, request } = await createMetadataHttpFixture(t);
  const management = '/Storage/Management', configuration = '/Storage/Configuration';
  const id = 'Remote_Films-2', type = 'webdav';
  const password = randomUUID(), replacement = randomUUID();
  const values = { baseUrl: 'https://storage.example/dav/', username: 'operator' };
  const page = await request(management);
  assert.equal(page.status, 200);
  assert.ok(page.body.types.find((row: { type: string }) => row.type === type).fields
    .some((field: { id: string; kind: string }) => field.id === 'password' && field.kind === 'secret'));
  const create = { revision: page.body.revision, action: 'create-instance', id, type, values, secrets: { password }, permissions: ['create'] };
  const post = (body: unknown) => request(management, { method: 'POST', body });
  const race = await Promise.all([post(create), post(create)]);
  assert.deepEqual(race.map(response => response.status).sort(), [200, 409]);
  const result = race.find(response => response.status === 200)!;
  const instance = (page: typeof result) => page.body.instances.find((row: { id: string }) => row.id === id);
  const saved = instance(result);
  assert.deepEqual(saved.assigned, ['password']);
  assert.deepEqual(saved.writes, ['create']);
  assert.equal(saved.values.username, values.username);
  assert.equal(saved.values.password, undefined);
  const current = runtime.storage.configuration().instances.find(entry => entry.id === id)!;
  const ciphertext = current.credentials!.password;
  assert.ok(ciphertext && ciphertext !== password);
  const file = await readFile(runtime.backups!.storageConfigurationPath, 'utf8');
  assert.ok(file.includes(ciphertext) && !file.includes(password));
  const document = await request(configuration);
  assert.deepEqual(instance(document).credentials, { password: true });
  const write = (body: unknown) => request(configuration, { method: 'POST', body });
  const injected = structuredClone(document.body);
  injected.instances.find((row: { id: string }) => row.id === id).credentials.password = ciphertext;
  assert.equal((await write(injected)).status, 400);
  const redirected = structuredClone(document.body);
  redirected.instances.find((row: { id: string }) => row.id === id).config.baseUrl = 'https://other.example/';
  assert.equal((await write(redirected)).status, 400);
  const update = { ...create, action: 'update-instance', revision: result.body.revision, secrets: {} };
  for (const edit of [
    { type: 'local' }, { secrets: { unknown: replacement } }, { values: { ...values, username: 'other' } },
    { values: { ...values, password } }, { permissions: ['conditionalWrite'] }, { permissions: ['atomicReplace', 'replace'] },
    { values: { ...values, baseUrl: 'https://other.example/' } },
  ]) {
    const rejected = await post({ ...update, ...edit });
    assert.equal(rejected.status, 400);
    assert.ok(!rejected.bytes.includes(password) && !rejected.bytes.includes(replacement));
  }
  assert.equal(runtime.storage.deliveryStatus().revision, update.revision);
  const edited = await post({ ...update, values: { ...values, timeoutMs: 1200 } });
  assert.equal(edited.status, 200);
  assert.equal(instance(edited).values.timeoutMs, 1200);
  assert.equal(runtime.storage.configuration().instances.find(entry => entry.id === id)!.credentials!.password, ciphertext);
  const rotated = await post({ ...update, revision: edited.body.revision,
    values: { ...values, username: 'new-viewer' }, secrets: { password: replacement } });
  assert.equal(rotated.status, 200);
  assert.notEqual(runtime.storage.configuration().instances.find(entry => entry.id === id)!.credentials!.password, ciphertext);
  const roundTrip = await write((await request(configuration)).body);
  assert.equal(roundTrip.status, 200);
  assert.deepEqual(instance(roundTrip).credentials, { password: true });
  for (const response of [page, ...race, document, edited, rotated, roundTrip, await request('/Storage/Status'), await request(management)]) {
    for (const secret of [password, replacement, ciphertext]) assert.equal(response.bytes.includes(secret), false);
  }
  const cleared = await post({ ...update, revision: runtime.storage.deliveryStatus().revision, secrets: { password: null } });
  assert.equal(cleared.status, 200);
  assert.deepEqual(instance(cleared).assigned, []);
  assert.equal(Object.hasOwn(runtime.storage.configuration().instances.find(entry => entry.id === id)!, 'credentials'), false);
  const removed = await post({ action: 'remove-instance', id, revision: cleared.body.revision });
  assert.equal(removed.status, 200);
  assert.equal(instance(removed), undefined);
});
