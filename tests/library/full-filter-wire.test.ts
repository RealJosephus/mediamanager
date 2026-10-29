import { fixtureValue } from '../helpers/required-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertCompleteFilterHttpResponses } from './full-filter-wire.ts';
const options = { scenarioName: 'filter-wire-unit', nativeServerId: 'native-isolated' };
const response = (body: { Items?: Array<{ Id: string; Type: string; ServerId: string; CommunityRating: number; RunTimeTicks: number; MediaSources: { SupportsTranscoding: boolean; }[]; Unknown: { preserved: null; }; }>; TotalRecordCount?: number; StartIndex?: number; title?: string; status?: number; traceId?: string; errors?: { traceId: string[]; } }, native = false, status = 200) => ({ status, contentType: 'application/json; charset=utf-8',
  bodyText: JSON.stringify(body), [native ? 'bodyJson' : 'body']: body });
const pair = () => {
  const body = { Items: [{ Id: 'item', Type: 'Movie', ServerId: 'native-isolated', CommunityRating: 7.5, RunTimeTicks: 72000000000,
    MediaSources: [{ SupportsTranscoding: true }], Unknown: { preserved: null } }], TotalRecordCount: 1, StartIndex: 0 };
  const observed = structuredClone(body); observed.Items[0].ServerId = 'filter_wire_unit-postgres';
  return { actual: { serverId: 'filter_wire_unit-postgres', cases: [{ name: 'one', endpoints: [{ endpoint: 'items', response: response(observed) }] }] },
    native: { records: [{ name: 'one', endpoint: 'items', response: response(body, true) }] } };
};
test('complete response guard retains unknown/null fields and exact non-identity values', () => {
  const value = pair(); assert.equal(assertCompleteFilterHttpResponses(value.actual, value.native, options).responses, 1);
  for (const field of ['CommunityRating', 'RunTimeTicks', 'Unknown']) {
    const copy = structuredClone(value); const item = (copy.actual.cases[0].endpoints[0].response.body as { Items: ArrayLike<unknown> }).Items[0];
    delete (item as Record<string, unknown>)[field]; copy.actual.cases[0].endpoints[0].response.bodyText = JSON.stringify(copy.actual.cases[0].endpoints[0].response.body);
    assert.throws(() => assertCompleteFilterHttpResponses(copy.actual, copy.native, options));
  }
});
test('complete response guard rejects changed static capability, status and unbound ServerId', () => {
  for (const change of [(value: ReturnType<typeof pair>['actual']['cases'][number]['endpoints'][number]['response']) => { (((value.body as { Items: ArrayLike<unknown> }).Items[0] as { MediaSources: ArrayLike<unknown> }).MediaSources[0] as { SupportsTranscoding: boolean }).SupportsTranscoding = false; },
    (value: { status: number }) => { value.status = 204; }, (value: ReturnType<typeof response>) => { (value.body as { Items: { ServerId: string }[] }).Items[0].ServerId = 'unexpected'; }]) {
    const value = pair(), observed = value.actual.cases[0].endpoints[0].response;
    change(observed); observed.bodyText = JSON.stringify(observed.body);
    assert.throws(() => assertCompleteFilterHttpResponses(value.actual, value.native, options));
  }
});
test('complete response guard never drops successful or nested trace fields', () => {
  const value = pair(), observed = value.actual.cases[0].endpoints[0].response;
  ((observed.body as { Items: ArrayLike<unknown> }).Items[0] as { traceId: string }).traceId = 'not-a-problem'; observed.bodyText = JSON.stringify(observed.body);
  assert.throws(() => assertCompleteFilterHttpResponses(value.actual, value.native, options));
});
test('root problem traces preserve presence and type while raw JSON remains checked', () => {
  const a = { title: 'Bad request', status: 400, traceId: '00-' + 'a'.repeat(32) + '-' + 'b'.repeat(16) + '-01' };
  const e = { ...a, traceId: '00-' + 'c'.repeat(32) + '-' + 'd'.repeat(16) + '-01' };
  const actual = { serverId: 'filter_wire_unit-postgres', cases: [{ name: 'error', endpoints: [{ endpoint: 'items', response: response(a, false, 400) }] }] };
  const native = { records: [{ name: 'error', endpoint: 'items', response: response(e, true, 400) }] };
  assert.doesNotThrow(() => assertCompleteFilterHttpResponses(actual, native, options));
  actual.cases.push(structuredClone(actual.cases[0])); native.records.push(structuredClone(native.records[0]));
  assert.equal(assertCompleteFilterHttpResponses(actual, native, options).responses, 2);
  for (const traceId of ['', null, 5]) {
    const copy = structuredClone(actual), observed = copy.cases[0].endpoints[0].response;
    (observed.body as { traceId: null | string | number }).traceId = traceId; observed.bodyText = JSON.stringify(observed.body);
    assert.throws(() => assertCompleteFilterHttpResponses(copy, native, options));
  }
  const absent = structuredClone(actual), observed = absent.cases[0].endpoints[0].response;
  delete (observed.body as { traceId: unknown }).traceId; observed.bodyText = JSON.stringify(observed.body);
  assert.throws(() => assertCompleteFilterHttpResponses(absent, native, options));
  actual.cases.pop(); native.records.pop(); actual.cases[0].endpoints[0].response.bodyText = '{}';
  assert.throws(() => assertCompleteFilterHttpResponses(actual, native, options));
});

test('an empty response body and the JSON literal null remain distinct', () => {
  const actual = { serverId: 'filter_wire_unit-postgres', cases: [{ name: 'empty', endpoints: [{ endpoint: 'detail', response: { status: 404,
    contentType: 'application/json', bodyText: '', body: null } }] }] };
  const native = { records: [{ name: 'empty', endpoint: 'detail', response: { status: 404,
    contentType: 'application/json', bodyText: '', bodyJson: null } }] };
  assert.equal(assertCompleteFilterHttpResponses(actual, native, options).responses, 1);
  actual.cases[0].endpoints[0].response.bodyText = 'null';
  assert.throws(() => assertCompleteFilterHttpResponses(actual, native, options));
});

test('a native plain-text controller failure retains every response byte', () => {
  const actual = { serverId: 'filter_wire_unit-postgres', cases: [{ name: 'failed', endpoints: [{ endpoint: 'items', response: { status: 500,
    contentType: 'text/plain; charset=utf-8', bodyText: 'Error processing request.', body: null } }] }] };
  const native = { records: [{ name: 'failed', endpoint: 'items', response: { status: 500,
    contentType: 'text/plain; charset=utf-8', bodyText: 'Error processing request.' } }] };
  assert.equal(assertCompleteFilterHttpResponses(actual, native, options).responses, 1);
  actual.cases[0].endpoints[0].response.bodyText += '\n';
  assert.throws(() => assertCompleteFilterHttpResponses(actual, native, options));
});

test('business dictionaries and unknown nested values retain identity-like names literally', () => {
  const value = pair();
  const business = { ServerId: 'provider-server', traceId: 'provider-trace', DateCreated: '2026-01-01T00:00:00Z',
    Path: '/provider/path', Id: 'provider-id' };
  for (const [native, observed] of [[true, value.native.records[0].response], [false, value.actual.cases[0].endpoints[0].response]] satisfies [unknown, unknown][]) {
    const body = observed[native ? 'bodyJson' : 'body'];
    ((body as { Items: ArrayLike<unknown> }).Items[0] as { ProviderIds: { ServerId: string; traceId: string; DateCreated: string; Path: string; Id: string; } }).ProviderIds = structuredClone(business);
    ((body as { Items: ArrayLike<unknown> }).Items[0] as { Unknown: { Id: string; Type: string; ServerId: string; traceId: string; } }).Unknown = { Id: 'opaque', Type: 'Movie', ServerId: 'unknown-server', traceId: 'unknown-trace' };
    ((body as { Items: ArrayLike<unknown> }).Items[0] as { traceId: string }).traceId = 'ordinary-item-field';
    observed.bodyText = JSON.stringify(body);
  }
  assert.equal(assertCompleteFilterHttpResponses(value.actual, value.native, options).responses, 1);
  for (const field of Object.keys(business)) {
    const copy = structuredClone(value), observed = copy.actual.cases[0].endpoints[0].response;
    (fixtureValue((observed.body as { Items: ArrayLike<unknown> }).Items[0], "ProviderIds") as Record<string, string>)[field] += '-changed'; observed.bodyText = JSON.stringify(observed.body);
    assert.throws(() => assertCompleteFilterHttpResponses(copy.actual, copy.native, options), field);
  }
  const copy = structuredClone(value), observed = copy.actual.cases[0].endpoints[0].response;
  (fixtureValue((observed.body as { Items: ArrayLike<unknown> }).Items[0], "Unknown") as { ServerId: string }).ServerId = 'different-business-value'; observed.bodyText = JSON.stringify(observed.body);
  assert.throws(() => assertCompleteFilterHttpResponses(copy.actual, copy.native, options));
});

test('ModelState entries named traceId remain part of the public error', () => {
  const body = { title: 'Bad request', status: 400, traceId: 'candidate-request', errors: { traceId: ['The traceId value is invalid.'] } };
  const actual = { serverId: 'filter_wire_unit-postgres', cases: [{ name: 'error', endpoints: [{ endpoint: 'items', response: response(body, false, 400) }] }] };
  const native = { records: [{ name: 'error', endpoint: 'items', response: response({ ...structuredClone(body), traceId: 'native-request' }, true, 400) }] };
  assert.equal(assertCompleteFilterHttpResponses(actual, native, options).responses, 1);
  body.errors.traceId[0] = 'A different binding failure.';
  actual.cases[0].endpoints[0].response.bodyText = JSON.stringify(body);
  assert.throws(() => assertCompleteFilterHttpResponses(actual, native, options));
});

test('a declared item carrying unknown problem-like fields keeps its business trace', () => {
  for (const status of [200, 400]) {
    const value = pair();
    for (const [native, observed] of [[true, value.native.records[0].response], [false, value.actual.cases[0].endpoints[0].response]] satisfies [unknown, unknown][]) {
      const body = { ...((observed[native ? 'bodyJson' : 'body'] as { Items: ArrayLike<unknown> }).Items[0] as object), status: 400,
        title: 'Metadata supplied title', traceId: 'metadata supplied trace' };
      observed[native ? 'bodyJson' : 'body'] = body; observed.bodyText = JSON.stringify(body); observed.status = status;
    }
    assert.equal(assertCompleteFilterHttpResponses(value.actual, value.native, options).responses, 1);
    const observed = value.actual.cases[0].endpoints[0].response;
    (observed.body as { traceId: string }).traceId = 'changed metadata trace'; observed.bodyText = JSON.stringify(observed.body);
    assert.throws(() => assertCompleteFilterHttpResponses(value.actual, value.native, options));
  }
});
