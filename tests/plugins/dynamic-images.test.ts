import { testDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fixturePackage, pluginFixture } from './fixture.ts';
import { MetadataImages } from '../../src/metadata/images.js';

const module = `
import fs from 'node:fs/promises';
import path from 'node:path';
export async function activate(context) {
  const record = value => fs.appendFile(path.join(context.dataPath,'events.txt'),value+'\\n');
  context.own(() => record('closed'));
  await context.register('metadata',{id:context.id,name:'Dynamic image plugin',providers:[{
    id:'cover',name:'Dynamic image plugin',kind:'image',imageSource:'dynamic',itemTypes:['Book'],imageTypes:['Primary'],
    async getImage(item,{type,signal}) {
      if(type !== 'Primary' || !signal) throw new Error('The dynamic operation options are missing.');
      await record('started');
      try {
        if(item.wait) await new Promise((resolve,reject) => {
          if(signal.aborted) reject(signal.reason);
          else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
        });
        return {bytes:Buffer.from('owned cover'),mimeType:'image/png'};
      } finally { await record('finished'); }
    }
  }]});
}
`;

test('dynamic getImage joins plugin request cancellation, disable drain and future admission checks', async t => {
  const fixture = await pluginFixture(t), directory = await fixturePackage(fixture.root);
  await writeFile(path.join(directory, 'index.js'), module);
  await fixture.host.install(directory);
  const provider = fixture.host.entries('metadata')[0].providers[0];
  function isDynamicFixture(value: typeof provider): value is typeof provider & {
    getImage(item: { wait?: boolean }, options: { type: 'Primary'; signal?: AbortSignal }): Promise<{ bytes: Buffer; mimeType: string }>;
  } {
    return value.id === 'cover' && value.imageSource === 'dynamic' && 'getImage' in value && typeof value.getImage === 'function';
  }
  assert.ok(isDynamicFixture(provider));
  const owned = await provider.getImage({}, { type: 'Primary' });
  const request = new AbortController(), requestWork = provider.getImage({ wait: true }, { type: 'Primary', signal: request.signal });
  const requestRejection = assert.rejects(requestWork, { name: 'AbortError' });
  request.abort(); await requestRejection;
  const work = provider.getImage({ wait: true }, { type: 'Primary' }), rejected = assert.rejects(work, { name: 'AbortError' });
  await fixture.host.setEnabled('fixture', false); await rejected;
  assert.deepEqual(fixture.host.entries('metadata'), []);
  assert.throws(() => provider.getImage({}, { type: 'Primary' }), { status: 503 });
  assert.equal(owned.bytes.toString(), 'owned cover', 'returned byte ownership survives plugin disable');
  const events = (await readFile(path.join(fixture.host.directory, 'data', 'fixture', 'events.txt'), 'utf8')).trim().split('\n');
  assert.equal(events.filter(value => value === 'started').length, 3);
  assert.equal(events.filter(value => value === 'finished').length, 3);
  assert.equal(events.filter(value => value === 'closed').length, 1);
});

test('MetadataImages close aborts and drains an active dynamic operation before rejecting new work', async () => {
  const started = Promise.withResolvers<void>(), cleanup = Promise.withResolvers<void>(), service = new MetadataImages();
  const provider = { id: 'owned', kind: 'image', itemTypes: ['Book'], imageSource: 'dynamic', name: 'Owned resource', imageTypes: ['Primary'] as const, async getImage(_item: import('../../src/metadata/images.js').MetadataImageItem, { signal }: Record<string, unknown>): Promise<never> {
    assert.ok(signal instanceof AbortSignal);
    started.resolve();
    try { return await new Promise<never>((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); }); }
    finally { await cleanup.promise; }
  } };
  const loaded = testDouble<Parameters<typeof service.refreshProviders>[0]>({ item: { Type: 'Book' } });
  const work = service.refreshProviders(loaded, [], [provider]), rejected = assert.rejects(work, { name: 'AbortError' });
  await started.promise;
  let closed = false; const closing = service.close().then(() => { closed = true; });
  await new Promise<void>(resolve => setImmediate(resolve)); assert.equal(closed, false);
  cleanup.resolve(); await rejected; await closing;
  assert.throws(() => service.refreshProviders(loaded, [], [provider]), { name: 'AbortError' });
});
