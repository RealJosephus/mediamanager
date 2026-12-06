import { testDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PasswordResetService } from '../../src/users/password-reset-service.js';

test('password reset selects enabled provider identities and saves the captured user only after successful local start', async t => {
  const source = { Id: 'user', PasswordResetProviderId: 'example.reset' }, calls: Array<(string | null)[] | string[] | (string | boolean)[]> = [];
  const service = new PasswordResetService({ users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof PasswordResetService>[0]>['users']>>({
    async getUserByName(name) { calls.push(['lookup', name]); return source; },
    async saveUserSnapshot(user) { assert.equal(user, source); calls.push(['save']); }
  }), providers: [{ id: 'Example.Reset', enabled: true,
    async start(user, name, local) { assert.equal(user, source); calls.push(['start', name, local]); return { Action: 'PinCode' }; },
    async redeem() { return { Success: true, UsersReset: ['Example'] }; }
  }] });
  t.after(() => service.close());
  assert.deepEqual(await service.start('Name', true), { Action: 'PinCode' });
  assert.deepEqual(calls, [['lookup', 'Name'], ['start', 'Name', true], ['save']]); calls.length = 0;
  await service.start('Name', false); assert.deepEqual(calls, [['lookup', 'Name'], ['start', 'Name', false]]);
  service.providers[1].start = async () => { throw new Error('Provider failed'); }; calls.length = 0;
  await assert.rejects(service.start('Name', true), /Provider failed/u); assert.deepEqual(calls, [['lookup', 'Name']]);
});

test('redemption retains provider registration order, includes disabled providers and stops on the first provider exception', async t => {
  const calls: string[] = [], service = new PasswordResetService({ users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof PasswordResetService>[0]>["users"]>>({}), providers: [{ id: 'Example', enabled: false,
    start() { assert.fail('Redemption must not start a new reset'); }, async redeem(pin) { calls.push(pin); return { Success: true, UsersReset: ['Example'] }; }
  }] });
  t.after(() => service.close());
  service.defaultProvider.redeem = async () => { throw new Error('Default failed'); };
  await assert.rejects(service.redeem('PIN'), /Default failed/u); assert.deepEqual(calls, []);
  service.defaultProvider.redeem = async () => ({ Success: false, UsersReset: [] });
  assert.deepEqual(await service.redeem('PIN'), { Success: true, UsersReset: ['Example'] }); assert.deepEqual(calls, ['PIN']);
});

test('a custom reset provider can redeem a PIN absent from the default reset files', async t => {
  const programDataPath = await mkdtemp(path.join(tmpdir(), 'mm-reset-provider-'));
  const service = new PasswordResetService({ users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof PasswordResetService>[0]>["users"]>>({}), programDataPath, providers: [{ id: 'Example', enabled: true,
    start() { assert.fail('Redemption must not start a new reset'); }, async redeem(pin) { return { Success: pin === 'CUSTOM', UsersReset: pin === 'CUSTOM' ? ['Example'] : [] }; }
  }] });
  t.after(async () => { await service.close(); await rmdir(programDataPath); });
  assert.deepEqual(await service.redeem('CUSTOM'), { Success: true, UsersReset: ['Example'] });
  await assert.rejects(service.redeem('MISSING'), { status: 404 });
});

test('password reset closure rejects new requests and drains the admitted provider and user save', async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), saving = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const service = new PasswordResetService({ users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof PasswordResetService>[0]>['users']>>({
    async getUserByName() { return { PasswordResetProviderId: 'Example' }; },
    async saveUserSnapshot() { saving.resolve(); await finish.promise; }
  }), providers: [{ id: 'Example', enabled: true, async start() { started.resolve(); await release.promise; return { Action: 'PinCode' }; }, redeem() { assert.fail('Shutdown must reject redemption before consulting the provider'); } }] });
  const operation = service.start('Name', true); await started.promise;
  let closed = false; const closing = service.close().then(() => { closed = true; });
  await assert.rejects(service.start('Name', true), { status: 503 }); await assert.rejects(service.redeem('PIN'), { status: 503 });
  assert.equal(closed, false); release.resolve(); await saving.promise; assert.equal(closed, false);
  finish.resolve(); assert.deepEqual(await operation, { Action: 'PinCode' }); await closing; assert.equal(closed, true);
});
