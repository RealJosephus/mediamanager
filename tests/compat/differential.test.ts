import test from 'node:test';
import assert from 'node:assert/strict';
import { compareObservations } from './differential.ts';

test('differential detects intentional response, state, event and asset mutations', () => {
  const reference = { status: 200, headers: { 'content-language': 'zh-CN' }, body: { Id: 'a', Ticks: 9007199254740993n },
    database: [{ id: 'a', favorite: true }], assets: { 'a.nfo': Buffer.from('original') }, events: ['changed'] };
  assert.equal(compareObservations(reference, reference).equal, true);
  for (const field of ['status', 'headers', 'body', 'database', 'assets', 'events']) {
    const candidate = { ...structuredClone(reference), [field]: null };
    assert.equal(compareObservations(reference, candidate).equal, false, field);
  }
  const candidate = structuredClone(reference);
  candidate.body.Ticks = 9007199254740992n;
  assert.deepEqual(compareObservations(reference, candidate).differences[0].path, ['body', 'Ticks']);
});

test('normalization is explicit and rejects missing fields', () => {
  const rule = { path: ['time'], reason: 'Controlled clock offset', normalize: (value: unknown) => {
    assert.ok(typeof value === 'number');
    return value % 1000;
  } };
  assert.equal(compareObservations({time: 1001}, {time: 2001}, {rules: [rule]}).equal, true);
  assert.throws(() => compareObservations({}, {}, {rules: [rule]}), /Missing/);
});

test('opaque values and sparse array lengths retain their observable differences', () => {
  for (const [left, right] of [
    [new Date(0), new Date(1)],
    [new Map([['id', 1]]), new Map([['id', 2]])],
    [new Set(['a']), new Set(['b'])],
    [[], new Array(1)],
  ]) {
    const result = compareObservations({ value: left }, { value: right });
    assert.equal(result.equal, false);
    assert.deepEqual(result.differences.map(change => change.path), [['value']]);
  }
});
