import { testDouble } from '../helpers/test-double.ts';
import type { NativeItemEntity } from '../../src/library/native-item-entity-contracts.js';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import { requireFixture } from '../helpers/required-fixture.ts';
import assert from 'node:assert/strict';
import { createTestApplication } from '../helpers/application.ts';
import { ItemCreationService } from '../../src/library/item-creation-service.js';
import { serializeNativeItemData } from '../../src/library/native-item-data.js';
import { idKey, nonemptyId } from '../../src/library/records.js';
import { quoteIdentifier as q } from '../../src/database/model.js';
import { postgresTestRow } from '../database/postgres-fixture.ts';
import { setupChildrenFixture } from '../metadata/children-fixture.ts';
import { normalizeDeletionRecording } from './deletion-response-projection.ts';
import { assertProjectedEqual, publicJsonBody } from '../comparison-observations.ts';
import { input, recordCurrentItemDeletionOnce } from './item-deletion-fixture.ts';
import { fixtureId, entities, userFor } from './item-deletion-state.ts';

export const requiredValidationServices = ['postgres', 'dotnet', 'jellyfinDll'];
test('postgres: Item DELETE controller matrix uses production bounded lookup and permission with controlled SQL deletion', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES || !process.env.MEDIAMANAGER_JELLYFIN_DLL, timeout: 300000,
}, async t => {
  const { native } = await recordCurrentItemDeletionOnce();
  const fixture = await setupChildrenFixture(t);
  fixture.library.options.userRoot = { Id: fixtureId(1) };
  const creator = new ItemCreationService(fixture); fixture.library.itemCreation = creator;
  t.after(() => creator.close());
  fixture.library.options.isActiveRecording = item => item.Path === 'Z:\\SyntheticMedia\\active.mkv';
  let sample: { fail?: string; failAfter?: string; authenticated?: boolean; apiKey?: boolean; claim?: string; name: undefined | string | Error; accept?: string }, calls: Array<{ phase: string; id: string; userId?: null | string; DeleteFileLocation?: boolean; DeleteFromExternalProvider?: boolean; notifyParent?: boolean }>, committed: string[], user: ReturnType<typeof userFor>, userId: string | undefined;
  const originalLookup = fixture.library.getDeletionItem.bind(fixture.library);
  fixture.library.getDeletionItem = async (reference, options) => {
    calls.push({ phase: 'item', id: idKey(reference), userId: options!.user ? idKey(options!.user.Id) : null });
    return originalLookup(reference, options);
  };
  const commit = async (item: NativeItemEntity | null | undefined) => {
    calls.push({ phase: 'delete', id: idKey(item!.Id), DeleteFileLocation: true, DeleteFromExternalProvider: true, notifyParent: true });
    if (sample.fail === item!.Name) throw new Error('Controlled precommit failure.');
    await fixture.store.transaction(db => db.delete('BaseItems', { Id: item!.Id }));
    creator.unregisterItem(item!.Id); committed.push(idKey(item!.Id));
    if (sample.failAfter === item!.Name) throw new Error('Controlled postcommit failure.');
  };
  fixture.library.itemDeletion = testDouble<NonNullable<import('../../src/library/item-deletion-service.js').ItemDeletionService>>({ deleteItem: async (item, options, parent, notify) => {
    assert.deepEqual(options, { DeleteFileLocation: true, DeleteFromExternalProvider: true });
    assert.equal(parent, undefined); assert.equal(notify, true); await commit(item);
  } });
  const application = await createTestApplication({
    configuration: { IsStartupWizardCompleted: true }, library: fixture.library,
    authentication: {
      authenticate: async () => ({ IsAuthenticated: sample.authenticated !== false, IsApiKey: sample.apiKey === true, UserId: userId, User: user }),
      authorize: auth => { if (!auth.IsAuthenticated) throw Object.assign(new Error('Unauthorized'), { status: 401 }); },
    },
    users: { getUser: async (reference: string) => { calls.push({ phase: 'user', id: idKey(reference) }); return idKey(reference) === idKey(user.Id) ? user : null; } },
    playlists: { delete: async (reference, context) => {
      const { user, isApiKey } = requireFixture(context, 'playlist deletion context');
      assert.equal(isApiKey, user === null); await commit(await creator.getItemById(reference));
    } },
  });
  await new Promise<void>(resolve => application.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<Error | undefined>(resolve => application.server.close(resolve)));
  for (const scenario of input.cases) await t.test(scenario.name, async () => {
    sample = scenario; calls = []; committed = []; user = userFor(sample);
    userId = sample.claim === 'empty' ? fixtureId(0) : sample.claim === 'absent' ? undefined
      : sample.claim === 'missing' ? fixtureId(92) : user.Id;
    await creator.close();
    // Only the one newly-created fixture schema is reset between neutral
    // initial frames. This is not a cleanup of any retained historical schema.
    await fixture.database.client.query('TRUNCATE ' + q(fixture.database.schemaName) + '."BaseItems" CASCADE');
    await fixture.store.transaction(async db => {
      for (const item of entities()) {
        if (item.Path?.startsWith('C:\\FixtureState')) item.Path = item.Path.replace('C:\\FixtureState', fixture.stateRoot);
        const row = postgresTestRow('BaseItems', { Id: item.Id, Type: item.NativeType, Name: item.Name, Path: item.Path,
          ParentId: nonemptyId(item.ParentId) ? item.ParentId : null, IsFolder: item.IsFolder,
          Data: serializeNativeItemData(item) });
        await db.insert('BaseItems', row);
      }
    });
    const expected = native.results.find((row: { name: unknown }) => row.name === sample.name);
    assert.ok(expected, sample.name);
    const response = await fetch('http://127.0.0.1:' + listeningPort(application.server) + expected.requestPath, {
      method: 'DELETE', headers: { Accept: sample.accept ?? 'application/json' },
    });
    const body = await response.text(); let jsonBody = null;
    try { jsonBody = JSON.parse(body); } catch { /* Native production exception middleware emits plain text. */ }
    const remaining = (await fixture.database.rows('BaseItems', { columns: ['Id'] })).map(row => idKey(row.Id)).sort();
    const actual = { name: sample.name, requestPath: expected.requestPath,
      status: response.status, contentType: response.headers.get('content-type'), body, jsonBody,
      calls, committed, remaining };
    const { errors, ...projection } = expected;
    assertProjectedEqual(t, sample.name + ' public deletion response', actual, projection,
      response => publicJsonBody(normalizeDeletionRecording({ results: [response] }).results[0]));
    assert.equal(fixture.database.inTransaction, false);
  });
});
