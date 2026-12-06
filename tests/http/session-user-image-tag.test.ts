import { fixtureField, fixtureValue } from '../helpers/required-fixture.ts';

import { testDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { inspect } from 'node:util';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { PostgresDatabase } from '../../src/database/postgres.js';
import { createTestRuntime } from '../helpers/runtime.ts';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { nativeGuid } from '../../src/users/native.js';
import { userImageTag } from '../../src/users/user-service.js';
import { SessionService } from '../../src/sessions/service.js';
import { currentImageCacheTagOracle } from '../images/cache-tag-oracle.ts';
import nativeImageStages from '../sessions/fixtures/session-user-image-tag.json' with { type: 'json' };

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];

const client = {
  Client: 'SessionUserImageTagTest',
  Device: 'Image tag device',
  DeviceId: 'session-user-image-tag',
  Version: '1.0'
};

const images = nativeImageStages;

test('user image tags match current Native ImageProcessor paths, 100ns ticks and Guid byte order', async () => {
  const oracle = await currentImageCacheTagOracle();
  for (const sample of oracle.input.samples) assert.equal(userImageTag({ Path: sample.imagePath, LastModified: sample.modified }),
    oracle.observations.get(sample.name).userTag, sample.name);
  for (const LastModified of ['0000-01-01 00:00:00', '2026-02-30 00:00:00', '2026-09-27 24:00:00',
    '2026-09-27 12:34:56.12345678', '2026-09-27 12:34:56+00:00']) {
    assert.throws(() => userImageTag({ Path: 'X', LastModified }), /Invalid stored user image date/, LastModified);
  }
});

test('session activity returns no image tag on failure and restores it in the same session', async t => {
  const marker = Object.assign(new Error('profile image tag failed'), { code: 'controlled-profile-image' });
  const imageTagFailures: Array<Error & { code: string; }> = [];
  const errors: Array<{ duringImageFailure: boolean; error: unknown }> = [] as { duringImageFailure: boolean; error: unknown; }[];
  let failImageTag = true;
  const users: InstanceType<typeof EventEmitter> & { primaryImageTag?: () => string } = new EventEmitter();
  users.primaryImageTag = () => {
    if (failImageTag) { imageTagFailures.push(marker); throw marker; }
    return images.updated.tag;
  };
  const database = testDouble<PostgresDatabase>({ rows: async () => [] });
  const store: import('../../src/sessions/session-contracts.js').SessionStore<PostgresDatabase> =
    { run: async operation => operation(database), transaction: async operation => operation(database) };
  const sessions = new SessionService(testDouble<import('../../src/sessions/session-contracts.js').SessionOptions<PostgresDatabase>>({ store, users, serverId: 'image-tag-error-test', automaticProgress: false,
    onError: error => errors.push({ duringImageFailure: failImageTag, error }) }));
  const auth = { Client: 'ImageTagError', Device: 'Device', DeviceId: 'image-tag-error',
    Version: '1', User: { Id: 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA', Username: 'ImageTagErrorUser' } };
  try {
    const session = await sessions.logActivity(auth);
    assert.equal(session.UserPrimaryImageTag, null);
    assert.ok(imageTagFailures.length > 0, 'The controlled image lookup must actually fail.');
    assert.deepEqual(await sessions.getSessions(auth, { deviceId: auth.DeviceId }), [session]);

    failImageTag = false;
    const recovered = await sessions.logActivity({ ...auth, Device: 'Recovered device', Version: '2' });
    assert.equal(recovered.Id, session.Id);
    assert.equal(recovered.UserPrimaryImageTag, images.updated.tag);
    assert.equal(recovered.DeviceName, 'Recovered device');
    assert.equal(recovered.ApplicationVersion, '2');
    assert.equal(recovered.UserName, auth.User.Username);
    assert.deepEqual(await sessions.getSessions(auth, { deviceId: auth.DeviceId }), [recovered]);
  } finally {
    failImageTag = false;
    try { await sessions.close(); }
    finally { t.diagnostic(inspect({ imageTagFailures, errors }, { depth: null })); }
  }
});

test('PostgreSQL: session user image tags follow profile image changes without mutating ImageInfos',
  { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES }, async t => {
    const oracle = await currentImageCacheTagOracle();
    const tags = Object.fromEntries(['initial', 'updated'].map(stage => [stage, oracle.observations.get(`profile:${stage}`).userTag] as const));
    const evidence = { records: [] as Array<{ route: string; method: string; status: number; headers: { [k: string]: string; }; body: string; }>, observed: {}, currentTags: tags, historicalInput: images };
    t.after(() => writeFile(path.join(oracle.output, 'session-http.json'), stringifyNativeJson(evidence) + '\n', { flag: 'wx' }));
    const connectionString = process.env.MEDIAMANAGER_TEST_POSTGRES;
    const schema = `session_image_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const database = await PostgresDatabase.open({ connectionString, schema, create: true });
    const errors = [];
    const runtime = await createTestRuntime({ database, configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true },
      serverId: 'session-user-image-tag-test', serverName: 'Session user image tag test', onError: error => errors.push(error) });
    runtime.sessions.automaticProgress = false;

    try {
      const created = await runtime.users.createUser({ Name: 'SessionImageUser', Password: 'test-password' });
      const userId = nativeGuid(created.Id);
      const image = await database.insert('ImageInfos', { UserId: userId,
        Path: images.initial.Path, LastModified: images.initial.LastModified });

      const origin = `http://127.0.0.1:${runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port}`;
      const authorization = (token: unknown) => `MediaBrowser Client="${client.Client}", Device="${client.Device}", DeviceId="${client.DeviceId}", Version="${client.Version}"${token ? `, Token="${token}"` : ''}`;
      async function call(route: string, { token, method = 'GET', body }: { token?: unknown; method?: string; body?: { Username: string; Pw: string; } } = {}) {
        const response = await fetch(origin + route, { method, headers: {
          Authorization: authorization(token), ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
        }, ...(body === undefined ? {} : { body: stringifyNativeJson(body) }) });
        const text = await response.text();
        evidence.records.push({ route, method, status: response.status, headers: Object.fromEntries(response.headers), body: text });
        return { status: response.status,
          body: text && response.headers.get('content-type')?.includes('json') ? parseLosslessJson(text) : text };
      }
      const imageState = async () => (await database.rows('ImageInfos', { where: { UserId: userId } })).map(row => ({
        Id: row.Id, UserId: row.UserId, Path: row.Path, LastModified: row.LastModified
      }));
      const expectedImage = (values: { Path: string; LastModified: string; tag: string; }) => [{ Id: image.Id, UserId: userId, Path: values.Path, LastModified: values.LastModified }];
      const userTag = (value: Awaited<ReturnType<typeof call>>['body']) => (value as { PrimaryImageTag: unknown })?.PrimaryImageTag ?? null;
      const sessionTag = (value: unknown) => fixtureField(value, 'UserPrimaryImageTag') ?? null;

      const login = await call('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'SessionImageUser', Pw: 'test-password' } });
      assert.equal(login.status, 200);
      const token = (login.body! as Record<string, unknown>).AccessToken;
      const readProjection = async () => {
        const user = await call(`/Users/${created.Id}`, { token });
        const sessions = await call(`/Sessions?deviceId=${client.DeviceId}`, { token });
        assert.equal(user.status, 200);
        assert.equal(sessions.status, 200);
        assert.equal(fixtureValue(sessions, "body", "length"), 1);
        return { user: userTag(user.body), session: sessionTag(fixtureValue(sessions.body!, "0")) };
      };

      const initialObserved = {
        initial: {
          loginUser: userTag(((login.body! as Record<string, unknown>).User as Parameters<typeof userTag>[0])),
          loginSession: sessionTag((login.body! as Record<string, unknown>).SessionInfo!),
          ...await readProjection()
        }
      };
      const observed: typeof initialObserved & {
        updatedBeforeActivity?: Awaited<ReturnType<typeof readProjection>>;
        updated?: Awaited<ReturnType<typeof readProjection>>;
        deletedBeforeActivity?: Awaited<ReturnType<typeof readProjection>>;
        deleted?: Awaited<ReturnType<typeof readProjection>>;
      } = initialObserved;
      evidence.observed = observed;
      assert.deepEqual(await imageState(), expectedImage(images.initial));

      await database.update('ImageInfos', { Id: image.Id }, {
        Path: images.updated.Path, LastModified: images.updated.LastModified
      });
      observed.updatedBeforeActivity = await readProjection();
      assert.equal((await call('/Sessions/Capabilities', { token, method: 'POST' })).status, 204);
      observed.updated = await readProjection();
      assert.deepEqual(await imageState(), expectedImage(images.updated));

      await database.delete('ImageInfos', { Id: image.Id });
      observed.deletedBeforeActivity = await readProjection();
      assert.equal((await call('/Sessions/Capabilities', { token, method: 'POST' })).status, 204);
      observed.deleted = await readProjection();
      assert.deepEqual(await imageState(), []);

      assert.deepEqual(observed, {
        initial: { loginUser: tags.initial, loginSession: tags.initial,
          user: tags.initial, session: tags.initial },
        updatedBeforeActivity: { user: tags.updated, session: tags.initial },
        updated: { user: tags.updated, session: tags.updated },
        deletedBeforeActivity: { user: null, session: tags.updated },
        deleted: { user: null, session: null }
      });
    } finally {
      await runtime.close();
      const cleanup = await PostgresDatabase.open({ connectionString, schema });
      try {
        await cleanup.client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await cleanup.client.query(`DROP SCHEMA IF EXISTS "${schema}__mm" CASCADE`);
      } finally {
        await cleanup.close();
      }
    }
  });
