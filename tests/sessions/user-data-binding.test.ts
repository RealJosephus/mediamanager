import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fixture from './fixtures/user-data-binding/dto-reference.json' with { type: 'json' };
import { runtimeDateFixture } from './runtime-date-fixture.ts';
import { bindUserDataDto } from '../../src/http/user-data-binding.js';
import { isJsonDateTime, jsonDateTimeUtcTicks } from '../../src/http/json-date-time.js';
import { formatUtcTicks } from '../../src/syncplay/time.js';
import { nativeDate } from '../../src/sessions/user-data.js';
import { parseLosslessJson } from '../../src/core/json.js';
import { observeComparison } from '../comparison-observations.ts';

test('UpdateUserItemDataDto matches native binding and the host\'s persisted dates', t => {
  const nativeDateRow = runtimeDateFixture();
  for (const { name, source, expected } of fixture.cases) {
    if (expected.error) {
      assert.throws(() => bindUserDataDto(parseLosslessJson(source), source), error => {
        observeComparison(t, `${name}: binding error`, { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack'), ...(error as object) }, expected);
        assert.equal(failureProperty(error, 'status'), 400, name);
        assert.equal(failureProperty(error, 'message'), expected.Message, name);
        assert.equal(failureProperty(error, 'path'), expected.Path, name);
        assert.equal((error as Record<string, unknown>).line, expected.LineNumber, name);
        assert.equal((error as Record<string, unknown>).position, expected.BytePositionInLine, name);
        return true;
      }, name);
      continue;
    }
    const value = bindUserDataDto(parseLosslessJson(source), source);
    const actual = value == null ? null : Object.fromEntries(Object.entries(value).map(([key, entry]) => {
      if (typeof entry === 'bigint') return [key, { $integer: String(entry) }];
      if (typeof entry === 'number' && !Number.isFinite(entry)) return [key, { $float: String(entry) }];
      if (entry && key === 'LastPlayedDate') {
        assert.ok(isJsonDateTime(entry));
        const utc = jsonDateTimeUtcTicks(entry);
        return [key, { ticks: String(entry.ticks), kind: entry.kind, utcTicks: String(utc), stored: nativeDate(formatUtcTicks(utc)) }];
      }
      return [key, Object.is(entry, -0) ? 0 : entry] as const;
    }));
    if (expected.value?.LastPlayedDate) {
      const row = nativeDateRow(JSON.parse(source).LastPlayedDate);
      assert.equal(row.kind, expected.value.LastPlayedDate.kind);
      assert.deepEqual(actual, { ...expected.value, LastPlayedDate: {
        ticks: row.ticks, kind: row.kind, utcTicks: row.utc, stored: row.stored,
      } }, name);
    } else assert.deepEqual(actual, expected.value, name);
  }
});
