import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeLruCache } from '../../src/core/native-lru.js';
import input from '../library/fixtures/dot-ignore-rule/input.json' with { type: 'json' };
import native from '../library/fixtures/dot-ignore-rule/native.json' with { type: 'json' };
import { assertProjectedEqual } from '../comparison-observations.ts';

type QueueCounts = Pick<NativeLruCache<string, number>, 'hotCount' | 'warmCount' | 'coldCount'>;
const resident = <T extends QueueCounts>({ hotCount, warmCount, coldCount, ...value }: T) => value;

for (const sample of input.caches) test('native TU-Q operations: ' + sample.id, t => {
  const cache = new NativeLruCache<string, number>(sample.capacity);
  const group = native.caches.find(group => group.id === sample.id);
  assert.ok(group, sample.id);
  for (let index = 0; index < sample.actions.length; index++) {
    const action = sample.actions[index];
    let found = null, value = null;
    if (action.operation === 'set') {
      assert.ok(typeof action.key === 'string' && typeof action.value === 'number');
      cache.set(action.key, action.value);
    } else if (action.operation === 'get') {
      assert.ok(typeof action.key === 'string');
      const result = cache.get(action.key);
      found = result !== undefined; value = result ?? 0;
    } else if (action.operation === 'remove') {
      assert.ok(typeof action.key === 'string');
      const entry = [...cache.entries()].find(([key]) => key === action.key);
      found = cache.delete(action.key); value = entry?.[1] ?? 0;
    } else cache.clear();
    const actual = { operation: action.operation, key: action.key ?? '', found, value, count: cache.size,
      hotCount: cache.hotCount, warmCount: cache.warmCount, coldCount: cache.coldCount,
      entries: [...cache.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, value]) => ({ key, value })) };
    assertProjectedEqual(t, `${sample.id}: operation ${index}`, actual, group.operations[index], resident);
  }
});
