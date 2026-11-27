import type { LosslessFixture } from '../helpers/lossless-fixture.ts';
import { requireFixture } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseLosslessJson } from '../../src/core/json.js';
import { idKey } from '../../src/library/records.js';
import { LibraryMetadataScanService } from '../../src/library/metadata-scan-service.js';
import { ItemUpdateType } from '../../src/metadata/save-manager.js';
import { assertDirectoryValidation } from './directory-validation-fixture.ts';

const root = new URL('./fixtures/folder-traversal/', import.meta.url);
const [input, native] = await Promise.all(['input.json', 'native.json']
  .map(async file => parseLosslessJson(await readFile(new URL(file, root), 'utf8')))) as [LosslessFixture<typeof import('./fixtures/folder-traversal/input.json'), 'RunTimeTicks'>, LosslessFixture<typeof import('./fixtures/folder-traversal/native.json'), 'RunTimeTicks' | 'runTimeTicks'>];
const source = requireFixture(input.find(sample => sample.name === 'recursive-new-descendants'), 'recursive descendants input');
const expected = requireFixture(native.results.find(result => result.name === source.name), 'recursive descendants result');

for (const dialect of ['postgres'] as const) test(`${dialect}: child metadata starts after recursive structure commits`, {
  skip: dialect === 'postgres' && !process.env.MEDIAMANAGER_TEST_POSTGRES
}, async t => {
  const sample = { ...structuredClone(source), refreshChildMetadata: true };
  const metadataCalls: { children: { id: string; name: unknown }[]; recursive?: boolean; descendants: string[]; signal?: AbortSignal }[] = [];
  const providerCalls: (string | null)[] = [], observedProgress: unknown[] = [], providerProgress: number[] = [];
  await assertDirectoryValidation(t, dialect, sample, expected, {
    reconciliation: true,
    reportProgress: (value: unknown) => observedProgress.push(value),
    onRefreshProgress: (event) => {
      if ('Name' in event.Item && event.Item.Name === 'Parent') providerProgress.push(event.Progress);
    },
    metadataScanner: ({ fixture, scheduler }) => {
      const scanner = new LibraryMetadataScanService({
        scheduler,
        library: fixture.library,
        metadata: testDouble<LibraryMetadataScanService['metadata']>({
          loadContext: fixture.loadContext,
          validateRefresh() {},
          async refreshLiveItem(reference) {
            const row = (await fixture.database.rows('BaseItems')).find(item => idKey(item.Id) === idKey(reference.Id));
            providerCalls.push(typeof row?.Name === 'string' ? row.Name : null);
            return { UpdateType: ItemUpdateType.None, Failures: 0 };
          },
        }),
      });
      return {
        async refreshAccessibleChildren(children, options, traversal) {
          const rows = await fixture.database.rows('BaseItems');
          const observed: { id: string; name: unknown }[] = [];
          for await (const page of children.pages()) for (const child of page) {
            const id = idKey(child.Id);
            assert.ok(rows.some(row => idKey(row.Id) === id), 'The refreshed child is visible to an independent SQL read.');
            observed.push({ id, name: child.Name });
          }
          metadataCalls.push({
            children: observed,
            recursive: traversal?.recursive,
            descendants: rows.map(row => row.Name).filter(name => name === 'A' || name === 'B').sort(),
            signal: options?.signal,
          });
          return scanner.refreshAccessibleChildren(children, options, traversal);
        },
        async refreshContainer() { assert.fail('An ordinary Folder must use the accessible child workset.'); },
      };
    },
  });

  assert.equal(metadataCalls.length, 1);
  assert.equal(metadataCalls[0].children.length, 1);
  assert.equal(metadataCalls[0].children[0].name, 'Curated title');
  assert.equal(metadataCalls[0].recursive, true);
  assert.deepEqual(metadataCalls[0].descendants, ['A', 'B'],
    'Recursive Folder validation must commit descendants before metadata traversal begins.');
  assert.equal(metadataCalls[0].signal, undefined);
  assert.deepEqual(providerCalls, ['Curated title', 'Sub', 'A', 'B']);
  assert.deepEqual(observedProgress.slice(0, 4), [5, 5.5, 6, 7]);
  assert.equal(observedProgress.at(-1), 100);
  assert.ok(observedProgress.indexOf(50) < observedProgress.lastIndexOf(100));
  assert.deepEqual(providerProgress.slice(0, 4), [5, 5.5, 6, 7]);
  assert.equal(providerProgress.at(-1), 100);
  assert.ok(providerProgress.every((value: number, index) => !index || value > providerProgress[index - 1]));
});
