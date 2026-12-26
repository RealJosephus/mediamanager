import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fixturePackage, pluginFixture } from './fixture.ts';

test('invalid or ambiguous authentication providers roll back the entire package', async t => {
  const { host, root } = await pluginFixture(t);
  for (const invalid of ["key:'first'", "key:'other.key'", "name:' '", 'authenticate:null', 'changePassword:null']) {
    const directory = await fixturePackage(root);
    await writeFile(path.join(directory, 'index.js'), `export async function activate(context) {
      const provider = { key: 'first', name: 'Example', authenticate() { return false; }, changePassword() { return false; } };
      await context.register('authentication', provider);
      await context.register('authentication', { ...provider, key:'second', ${invalid} });
    }`);
    await assert.rejects(host.install(directory), /authentication provider/i);
    assert.deepEqual(host.entries('authentication'), []);
  }
});

test('a provider cannot authorize an account with a truthy non-boolean result', async t => {
  const { host, root } = await pluginFixture(t);
  const directory = await fixturePackage(root);
  await writeFile(path.join(directory, 'index.js'), `export async function activate(context) {
    await context.register('authentication', { key: 'directory', name: 'Directory',
      authenticate() { return { success: true }; }, async changePassword() { return 'true'; } });
  }`);
  assert.equal((await host.install(directory)).status, 'active');
  const [provider] = host.entries('authentication');
  const identity = { Id: 'account', Username: 'User' };
  await assert.rejects(provider.authenticate(identity, ''), /unavailable/u);
  await assert.rejects(provider.changePassword(identity, ''), /unavailable/u);
});
