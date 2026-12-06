import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { bindSyncPlayDto, type SyncPlayDtoName } from '../../src/http/syncplay-binding.js';
import { isJsonDateTime, jsonDateTimeUtcTicks, parseJsonDateTime } from '../../src/http/json-date-time.js';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { formatUtcTicks } from '../../src/syncplay/time.js';
import { runtimeDateFixture, syncplayBindingFixture } from './runtime-date-fixture.ts';
import { observeComparison } from '../comparison-observations.ts';

const nativeDate = runtimeDateFixture();
const cases = syncplayBindingFixture();
for (const { input, result } of cases) test(`SyncPlay native ${input.kind} binding: ${input.name ?? ''} ${input.source}`, t => {
  const body = parseLosslessJson(input.source);
  if (input.kind === 'date') {
    if (result.error) assert.throws(() => parseJsonDateTime(body), error => {
      observeComparison(t, 'date rejection', { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack'), ...Object(error) }, result);
      return true;
    });
    else {
      const actual = parseJsonDateTime(body);
      const native = nativeDate(body);
      assert.equal(actual.ticks.toString(), native.ticks);
      assert.equal(actual.kind, native.kind);
      assert.equal(actual.kind, result.kind);
      assert.equal(jsonDateTimeUtcTicks(actual).toString(), native.utc);
      if (actual.kind === 'Utc') assert.equal(JSON.stringify(formatUtcTicks(actual.ticks)), result.wire);
    }
  } else {
    assert.equal(input.kind, 'dto');
    assert.ok(input.name);
    const dtoName = input.name as SyncPlayDtoName;
    if (result.error) {
      assert.throws(() => bindSyncPlayDto(dtoName, body, input.source), error => {
        observeComparison(t, 'binding error', { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack'), ...Object(error) }, result);
        assert.equal(failureProperty(error, 'status'), 400);
        assert.equal(failureProperty(error, 'message'), result.Message); assert.equal(failureProperty(error, 'path'), result.Path);
        assert.equal((error as Record<string, unknown>).line, result.LineNumber); assert.equal((error as Record<string, unknown>).position, result.BytePositionInLine);
        return true;
      });
    } else {
      const actual = bindSyncPlayDto(dtoName, body, input.source);
      for (const [field, date] of Object.entries(result.dates ?? {})) {
        const value = actual?.[field];
        assert.ok(isJsonDateTime(value));
        assert.equal(value.ticks.toString(), date.ticks);
        assert.equal(value.kind, date.kind);
        actual![field] = (result.value! as Record<string, unknown>)[field];
      }
      assert.deepEqual(parseLosslessJson(stringifyNativeJson(actual)!), result.value ?? null);
    }
  }
});
