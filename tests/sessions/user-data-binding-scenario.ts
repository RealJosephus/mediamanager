import { fixtureString } from '../helpers/required-fixture.ts';
import assert from 'node:assert/strict';
import { parseLosslessJson, type LosslessJsonValue } from '../../src/core/json.js';
import { userDataBindingCases } from './user-data-binding-cases.ts';

const itemId = '22222222222222222222222222222222';
const missingId = 'ffffffffffffffffffffffffffffffff';
const baseline = '{"Rating":4,"PlaybackPositionTicks":0,"PlayCount":0,"IsFavorite":false,"Played":false,"LastPlayedDate":"2026-09-20T12:00:00Z"}';
interface BindingRequest {
  actor?: string;
  method?: string;
  source?: string | null;
  contentType?: string | null;
}
interface BindingResponse {
  status: number;
  contentType: string | null;
  language: string | null;
  body: LosslessJsonValue;
  rawText: string;
}
interface BindingObservation { name: string; response: BindingResponse; state: BindingResponse }

export async function recordUserDataBinding(origin: string) {
  const actors: Record<string, { AccessToken: string; userId: string }> = {}, records: BindingObservation[] = [];
  const authorization = (actor: string) => `MediaBrowser Client="UserDataBinding", Device="Isolated", DeviceId="user-data-${actor}", Version="1"${actors[actor]?.AccessToken ? `, Token="${actors[actor].AccessToken}"` : ''}`;
  async function request(route: string, { actor = 'admin', method = 'POST', source, contentType = 'application/json' }: BindingRequest = {}): Promise<BindingResponse> {
    const response = await fetch(origin + route, { method, headers: { Authorization: authorization(actor), ...(contentType === null ? {} : { 'Content-Type': contentType }) }, body: source });
    const rawText = await response.text();
    let body: LosslessJsonValue = rawText; try { body = parseLosslessJson(rawText); } catch {}
    return { status: response.status, contentType: response.headers.get('content-type'), language: response.headers.get('content-language'), body, rawText };
  }
  for (const [actor, username, password] of [['admin', 'CoreFlowAdmin', 'isolated-core-flow-password'], ['reader', 'CoreFlowReader', 'isolated-reader-password']] as const) {
    const login = await request('/Users/AuthenticateByName', { actor, source: JSON.stringify({ Username: username, Pw: password }) });
    assert.equal(login.status, 200, `${actor} login`);
    actors[actor] = { AccessToken: fixtureString(login.body, 'AccessToken'), userId: fixtureString(login.body, 'User', 'Id') };
  }
  const route = `/UserItems/${itemId}/UserData`;
  const record = async (name: string, target: string, options: BindingRequest) => {
    const reset = await request(route, { source: baseline });
    assert.equal(reset.status, 200, `reset before ${name}`);
    const response = await request(target, options);
    const state = await request(route, { method: 'GET' });
    records.push({ name, response, state });
  };
  for (const entry of userDataBindingCases()) await record(entry.name, route, { source: entry.source });
  for (const [name, source, contentType] of [['empty-body', '', 'application/json'], ['missing-content-type', '{}', null], ['text-content-type', '{}', 'text/plain'], ['vendor-json', '{"PlayCount":5}', 'application/vnd.test+json'], ['multiline-error', '{\n  "LastPlayedDate":false\n}', 'application/json']] satisfies [string, string, string | null][]) await record(name, route, { source, contentType });
  const userId = actors.admin.userId;
  for (const [name, target, options] of [
    ['legacy-valid-date', `/Users/${userId}/Items/${itemId}/UserData`, { source: '{"LastPlayedDate":"2026-09-27T12:34:56.1234567+08:00"}' }],
    ['legacy-invalid-field', `/Users/${userId}/Items/${itemId}/UserData`, { source: '{"PlayedPercentage":false}' }],
    ['missing-item', `/UserItems/${missingId}/UserData`, { source: '{}' }],
    ['invalid-before-missing-item', `/UserItems/${missingId}/UserData`, { source: '{"PlayCount":false}' }],
    ['missing-user', `${route}?userId=${missingId}`, { source: '{}' }],
    ['cross-user', `${route}?userId=${userId}`, { actor: 'reader', source: '{}' }],
    ['binding-before-cross-user', `${route}?userId=${userId}`, { actor: 'reader', source: '{"PlayCount":false}' }],
    ['authentication-before-binding', route, { actor: 'anonymous', source: '{"PlayCount":false}' }]
  ] satisfies [string, string, BindingRequest][]) await record(name, target, options);
  return { records };
}

export function normalizeUserDataBinding(recording: Awaited<ReturnType<typeof recordUserDataBinding>>) {
  const normalize = ({ rawText: _rawText, ...response }: BindingResponse) => {
    const body = response.body && typeof response.body === 'object' ? { ...response.body } : response.body;
    if (body && typeof body === 'object' && 'traceId' in body && body.traceId) {
      const { traceId } = body;
      assert.equal(typeof traceId, 'string'); assert.ok(typeof traceId === 'string' && traceId.length > 0);
      body.traceId = '<trace-id>';
    }
    return { ...response, body };
  };
  return recording.records.map(({ name, response, state }) => ({ name, response: normalize(response), state: normalize(state) }));
}
