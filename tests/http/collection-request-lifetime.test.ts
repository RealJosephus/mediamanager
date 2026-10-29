import { testDouble } from '../helpers/test-double.ts';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApplication } from '../helpers/application.ts';

test('Collection HTTP keeps its request context through DTO projection and closes new admission before draining', async t => {
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const actions: string[] = [];
  const application = await createTestApplication({
    configuration: { IsStartupWizardCompleted: true },
    authentication: { authenticate: async () => ({}), authorize() {} },
    runWithContext: async (operation: () => unknown) => {
      actions.push('scope-start');
      try { return await operation(); } finally { actions.push('scope-dispose'); }
    },
    collections: testDouble<NonNullable<NonNullable<Parameters<typeof createTestApplication>[0]>["collections"]>>({ withCreatedItem: async (_options: Parameters<NonNullable<NonNullable<NonNullable<NonNullable<Parameters<typeof createTestApplication>[0]>["collections"]>>["withCreatedItem"]>>[0], consume: (value: { Id: string; }) => unknown) => {
      actions.push('owner-acquire');
      try { return await consume({ Id: '11111111-1111-1111-1111-111111111111' }); }
      finally { actions.push('owner-release'); }
    } }),
    library: { getItemDto: async item => {
      actions.push('dto-start'); entered.resolve(); await resume.promise;
      actions.push('dto-finish'); return { Id: item.Id };
    } },
  });
  await new Promise<void>(resolve => application.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { resume.resolve(); application.beginClose(); await application.drainRequests();
    await new Promise<Error | undefined>(resolve => application.server.close(resolve)); });
  const address = `http://127.0.0.1:${listeningPort(application.server)}/Collections?name=Lifetime`;
  const request = fetch(address, { method: 'POST' });
  await entered.promise;
  application.beginClose();
  let drained = false;
  const drain = application.drainRequests().then(() => { drained = true; });
  assert.equal((await fetch(address, { method: 'POST' })).status, 503);
  assert.equal(drained, false);
  assert.deepEqual(actions, ['scope-start', 'owner-acquire', 'dto-start']);
  resume.resolve();
  assert.equal((await request).status, 200);
  await drain;
  assert.deepEqual(actions, ['scope-start', 'owner-acquire', 'dto-start', 'dto-finish', 'owner-release', 'scope-dispose']);
});
