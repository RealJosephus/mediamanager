import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pluginFixture } from './fixture.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';

test('intro provider disable cancels and drains an admitted plugin call', async t => {
  const fixture = await pluginFixture(t);
  const source = path.join(fixture.root, 'intro-package'); await mkdir(source);
  await writeFile(path.join(source, 'package.json'), JSON.stringify({ name: '@test/intro-cancel', version: '0.1.0', type: 'module',
    mediamanager: { id: 'intro-cancel', name: 'Controlled intro cancellation', entry: 'index.js' } }));
  await writeFile(path.join(source, 'index.js'), `import { rename, writeFile } from 'node:fs/promises'; import path from 'node:path';
    export async function activate(context) {
      await context.register('intro', { async getIntros(item, { user, signal }) {
        if (user.Name !== 'Reader' || !signal) throw new Error('Missing intro context.');
        if ('Password' in user || 'Policy' in user || 'Path' in item || 'UserData' in item) throw new Error('Received private fields.');
        if (item.Name === 'Catalog') {
          item.Tags.push('plugin');
          return new Set([{ ItemId: 'intro', extra: { mutable: true } }]);
        }
        const started = path.join(context.dataPath, 'started');
        // Publish admission after the marker contents have been written.
        await writeFile(started + '.pending', 'started');
        await rename(started + '.pending', started);
        try { await new Promise((resolve, reject) => {
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }); } finally { await writeFile(path.join(context.dataPath, 'drained'), 'drained'); }
      }});
    }`);
  await fixture.host.install(source);
  const provider = fixture.host.entries('intro')[0];
  const tags = ['catalog'];
  const viewer = { Id: 'reader', Name: 'Reader', Password: 'private', Policy: { IsAdministrator: true } };
  const catalog = testDouble<import('../../src/library/native-item-entity-contracts.js').NativeItemEntity>({
    Name: 'Catalog', Tags: tags, Path: 'private', UserData: [{ secret: true }],
  });
  const reflected = Object.getOwnPropertyDescriptor(provider, 'getIntros')!.value as typeof provider.getIntros;
  assert.equal(reflected, provider.getIntros);
  assert.deepEqual(await reflected(catalog, { user: viewer, signal: t.signal }), [{ ItemId: 'intro' }]);
  assert.deepEqual(tags, ['catalog']);
  const pending = provider.getIntros(testDouble<import('../../src/library/native-item-entity-contracts.js').NativeItemEntity>({ Name: 'Feature' }), testDouble<NonNullable<Parameters<typeof provider.getIntros>[1]>>({ user: { Name: 'Reader' } }));
  let cancellation;
  const rejected = assert.rejects(Promise.resolve(pending), (error: { name: unknown }) => {
    cancellation = error.name;
    return cancellation === 'AbortError';
  });
  const started = path.join(fixture.host.directory, 'data/intro-cancel/started');
  let admitted: Awaited<ReturnType<typeof readFile>>;
  for (let attempt = 0; ; attempt++) {
    try { admitted = await readFile(started, 'utf8'); break; }
    catch (error) { if (failureProperty(error, 'code') !== 'ENOENT' || attempt === 1000) throw error; await new Promise<void>(resolve => setTimeout(resolve, 5)); }
  }
  assert.equal(admitted, 'started');
  await assert.rejects(readFile(started + '.pending'), { code: 'ENOENT' });
  await fixture.host.setEnabled('intro-cancel', false); await rejected;
  assert.throws(() => reflected(catalog, { user: viewer, signal: t.signal }), { status: 503 });
  const providers = fixture.host.entries('intro');
  assert.deepEqual(providers, []);
  const drained = await readFile(path.join(fixture.host.directory, 'data/intro-cancel/drained'), 'utf8');
  assert.equal(drained, 'drained');
  let unavailableStatus: ReturnType<typeof failureProperty>;
  assert.throws(() => provider.getIntros(testDouble<import('../../src/library/native-item-entity-contracts.js').NativeItemEntity>({}), { user: { Id: '11111111-1111-1111-1111-111111111111' }, signal: t.signal }), error => {
    unavailableStatus = failureProperty(error, 'status');
    return unavailableStatus === 503;
  });
  const output = path.resolve(validationOutputRoot());
  await mkdir(output, { recursive: true });
  const evidence = await mkdtemp(path.join(output, 'intro-drain-'));
  await writeFile(path.join(evidence, 'report.json'), JSON.stringify({
    admitted, drained, cancellation, unavailableStatus, remainingProviders: providers.length,
  }) + '\n');
});
