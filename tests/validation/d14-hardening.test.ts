import { fixtureValue } from '../helpers/required-fixture.ts';


import { observationVariants } from '../helpers/observation-variants.ts';
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { structuredDiff } from '../../tools/compat/validate-core-flow.ts';
import { compareCoreStateDatabases } from '../../tools/compat/compare-core-state.ts';
import { filterEvidenceJson, redactPlainText } from '../../tools/compat/filter-reference-output.ts';
import { relocateDatabaseText, relocateFileContent, relocatePathString } from '../../tools/compat/relocate-paths.ts';
import { extractCSharpMethod } from '../../tools/compat/csharp-extract.ts';
import { assertWebObservationsClean } from '../web/web-observations.ts';
import { isNetworkProbe } from '../web/fixtures/restart/network-probes.mts';
import { responseContract } from '../library/item-filter-http-scenario.ts';

test('D14-01: structuredDiff distinguishes arrays from objects and detects extra array elements', () => {
  assert.ok(structuredDiff([], {}).length > 0);
  assert.ok(structuredDiff(['a', 'b'], { 0: 'a', 1: 'b' }).length > 0);
  assert.ok(structuredDiff([1], [1, 2]).some((entry: { path: string }) => entry.path === '/length'));
  assert.deepEqual(structuredDiff({ items: [1, { ok: true }] }, { items: [1, { ok: true }] }), []);
});

test('D14-02: compareCoreStateDatabases pairs AccessSchedules by business key and ignores surrogate Id/RowVersion', () => {
  const admin = '11111111-1111-1111-1111-111111111111';
  const reader = '22222222-2222-2222-2222-222222222222';
  const ids = { adminId: admin.replaceAll('-', ''), readerId: reader.replaceAll('-', '') };
  const makeDb = (scheduleId: number, rowVersion: number, revoked = true) => ({
    rows(table: unknown) {
      if (table === 'Users') return [{ Id: admin, Username: 'Admin', LastLoginDate: 't1', LastActivityDate: 't1', RowVersion: rowVersion }];
      if (table === 'Permissions') return [{ Id: scheduleId, UserId: admin, Kind: 0, Value: 1, RowVersion: rowVersion }];
      if (table === 'Preferences') return [];
      if (table === 'AccessSchedules') return [{ Id: scheduleId, UserId: admin, DayOfWeek: 1, StartHour: 8, EndHour: 18, RowVersion: rowVersion }];
      if (table === 'UserData') return [];
      if (table === 'Devices') return revoked ? [] : [{ DeviceId: 'core-flow-1' }];
      return [];
    },
  });
  const matching = compareCoreStateDatabases(makeDb(1, 1, true), makeDb(99, 5, true), ids);
  assert.equal(matching.passed, true);
  assert.deepEqual(matching.differences, []);

  const unrevoked = compareCoreStateDatabases(makeDb(1, 1, true), makeDb(99, 5, false), ids);
  assert.equal(unrevoked.passed, false);
  assert.equal(unrevoked.candidateLogoutRevokedDevices, false);
});

test('core state comparison normalizes GUIDs and counts repeated business keys', () => {
  const admin = 'a0111111-1111-1111-1111-111111111111', item = 'b0222222-2222-2222-2222-222222222222';
  const compact = (value: string) => value.replaceAll('-', '').toUpperCase();
  const ids = { adminId: admin, readerId: '22222222-2222-2222-2222-222222222222' };
  const makeDb = (adminId: string, itemId: string, ratings: number[]) => ({
    rows(table: unknown) {
      if (table === 'Users') return [{ Id: adminId, Username: 'Admin' }];
      if (table === 'UserData') return ratings.map(Rating => ({ UserId: adminId, ItemId: itemId, CustomDataKey: 'movie', Rating }));
      return [];
    },
  });
  const reference = makeDb(admin, item, [2, 8]), candidate = (ratings: number[]) => makeDb(compact(admin), compact(item), ratings);
  assert.equal(compareCoreStateDatabases(reference, candidate([8, 2]), ids).passed, true);
  const key = `${admin.replaceAll('-', '')}/${item.replaceAll('-', '')}/movie`;
  const extra = compareCoreStateDatabases(reference, candidate([8, 2, 2]), ids);
  assert.equal(extra.passed, false);
  assert.deepEqual(extra.differences, [{ table: 'UserData', key, unexpected: true }]);
  const missing = compareCoreStateDatabases(reference, candidate([8]), ids);
  assert.equal(missing.passed, false);
  assert.deepEqual(missing.differences, [{ table: 'UserData', key, missing: true }]);
});

test('D14-04: filterEvidenceJson redacts escaped/overlapping secrets structurally without corrupting JSON', () => {
  const trickySecret = 'p"a\\s{s}w:o,r\nd';
  const shortSecret = 'sha';
  const payload = {
    request: {
      headers: { Authorization: `MediaBrowser Token="${trickySecret}"` },
      bodyText: JSON.stringify({ Pw: trickySecret, note: `contains ${trickySecret} and ${shortSecret}` }),
    },
    response: {
      AccessToken: trickySecret,
      date: new Date('2026-01-02T03:04:05.000Z'),
      count: 42n,
    },
  };
  const secrets = new Set([shortSecret]);
  const text = filterEvidenceJson(payload, secrets);
  const parsed = JSON.parse(text);
  assert.equal(text.includes(trickySecret), false);
  assert.match(parsed.response.AccessToken, /^\[credential-sha256:[a-f0-9]{64}\]$/u);
  assert.equal(parsed.response.date, '2026-01-02T03:04:05.000Z');
  assert.equal(parsed.response.count, '42');
  const innerBody = JSON.parse(parsed.request.bodyText);
  assert.equal(innerBody.Pw, parsed.response.AccessToken);
  assert.equal(innerBody.note.includes(trickySecret), false);

  const logRedacted = redactPlainText(`error token=${trickySecret} key=${shortSecret}`, secrets);
  assert.equal(logRedacted.includes(trickySecret), false);
  assert.equal(logRedacted.includes('[credential-sha256:'), true);
});

test('filter evidence recognizes camel-case credentials and mixed-case body fields', () => {
  const token = 'example-session-value';
  const password = 'example "password" with a \\';
  const secrets = new Set<string>();
  const filtered = JSON.parse(filterEvidenceJson({
    response: { accessToken: token },
    request: { BodyText: JSON.stringify({ passWORD: password, label: 'ordinary text' }) },
  }, secrets));

  const placeholder = /^\[credential-sha256:[a-f0-9]{64}\]$/u;
  const body = JSON.parse(filtered.request.BodyText);
  assert.match(filtered.response.accessToken, placeholder);
  assert.match(body.passWORD, placeholder);
  assert.equal(body.label, 'ordinary text');
  assert.equal(redactPlainText(`${token} ${password}`, secrets), `${filtered.response.accessToken} ${body.passWORD}`);
});

test('D14-05: relocateDatabaseText preserves JSON string escaping and respects path segment boundaries', () => {
  const from = path.resolve(process.platform === 'win32' ? 'D:\\source\\ref' : '/source/ref');
  const to = path.join(from, 'nested');
  const embedded = `${process.platform === 'win32' ? 'unrelated' : '/unrelated'}${from}${path.sep}data${path.sep}item.mkv`;
  const jsonText = JSON.stringify({
    path: path.join(from, 'data', 'item.mkv'),
    sibling: `${from}-other${path.sep}data${path.sep}item.mkv`,
    embedded,
  });
  const relocatedJson = relocateDatabaseText(jsonText, from, to);
  const parsed = JSON.parse((relocatedJson as string));
  assert.equal(parsed.path, path.join(to, 'data', 'item.mkv'));
  assert.equal(parsed.sibling, `${from}-other${path.sep}data${path.sep}item.mkv`);
  assert.equal(parsed.embedded, embedded);

  const plain = relocatePathString(path.join(from, 'config', 'network.xml'), from, to);
  assert.equal(plain, path.join(to, 'config', 'network.xml'));

  const xml = relocateFileContent('network.xml', `<Path>${path.join(from, 'cache')}</Path>`, from, to);
  assert.equal(xml, `<Path>${path.join(to, 'cache')}</Path>`);
  assert.equal(relocateFileContent('network.xml', `<Path>${embedded}</Path>`, from, to), `<Path>${embedded}</Path>`);
  assert.equal(relocatePathString(pathToFileURL(path.join(from, 'cache')).href, from, to),
    pathToFileURL(path.join(to, 'cache')).href);
});

test('D14-08: extractCSharpMethod skips braces in comments/strings and rejects missing or unbalanced bodies', () => {
  const sample = [
    'public class Auth {',
    '  public static Dictionary<string, string> GetParts(string raw) {',
    '    // comment with { and }',
    '    /* block } { */',
    '    var a = "}";',
    '    var b = @"verbatim "" } {";',
    '    var c = \'}\';',
    '    return new Dictionary<string, string>();',
    '  }',
    '}',
  ].join('\n');
  const extracted = extractCSharpMethod(sample, 'public static Dictionary<string, string> GetParts(');
  assert.ok(extracted.endsWith('  }'));
  assert.throws(() => extractCSharpMethod(sample, 'MissingMethod('), /Missing C# method signature/u);
  assert.throws(() => extractCSharpMethod('public void Broken() { if (true) {', 'public void Broken('), /Unbalanced braces/u);
});

test('D14-10: assertWebObservationsClean rejects runtime, client, page, console, 5xx, and unexpected 4xx/failures', () => {
  const fixture = { origin: 'http://127.0.0.1:8096', errors: [] };
  const client = { origin: 'http://127.0.0.1:8097', errors: [] };
  assert.doesNotThrow(() => assertWebObservationsClean({
    fixture,
    client,
    requests: [
      { origin: client.origin, path: '/favicon.ico', status: 404 },
      { origin: fixture.origin, path: '/Videos/1/stream', failure: 'net::ERR_ABORTED' },
    ],
  }));
  assert.throws(() => assertWebObservationsClean({ fixture: { ...fixture, errors: ['boom'] }, client }), /runtime errors/u);
  assert.throws(() => assertWebObservationsClean({ fixture, client: { ...client, errors: ['500'] } }), /static server errors/u);
  assert.throws(() => assertWebObservationsClean({ fixture, client, pageErrors: [{ message: 'ReferenceError' }] }), /page errors/u);
  assert.throws(() => assertWebObservationsClean({ fixture, client, consoleErrors: ['TypeError'] }), /console errors/u);
  assert.throws(() => assertWebObservationsClean({
    fixture, client, requests: [{ origin: fixture.origin, path: '/Items', status: 500 }],
  }), /5xx/u);
  assert.throws(() => assertWebObservationsClean({
    fixture, client, requests: [{ origin: fixture.origin, path: '/Items', status: 404 }],
  }), /4xx/u);
  const restart = {
    fixture,
    client,
    transitions: [{ kind: 'production-restart', startedAt: '2026-01-01T00:00:10.000Z', finishedAt: '2026-01-01T00:00:12.000Z' }],
    allowOfflineRestart: true,
  };
  const consoleError = { at: '2026-01-01T00:00:11.000Z', text: 'Failed to fetch' };
  const request = { origin: fixture.origin, path: '/System/Info', at: consoleError.at, failure: 'net::ERR_CONNECTION_REFUSED' };
  const afterRestart = '2026-01-01T00:00:20.000Z';
  assert.doesNotThrow(() => assertWebObservationsClean({ ...restart, consoleErrors: [consoleError], requests: [request] }));
  assert.throws(() => assertWebObservationsClean({
    ...restart, requests: [{ origin: fixture.origin, path: '/System/Endpoint', at: consoleError.at, status: 503 }],
    allowedHttpError: () => true,
  }), /5xx/u);
  assert.throws(() => assertWebObservationsClean({
    ...restart, consoleErrors: [{ ...consoleError, text: 'Unexpected application error' }],
  }), /console errors/u);
  assert.throws(() => assertWebObservationsClean({
    ...restart, consoleErrors: [{ ...consoleError, at: afterRestart }],
  }), /console errors/u);
  assert.throws(() => assertWebObservationsClean({
    ...restart, requests: [{ ...request, failure: 'net::ERR_BLOCKED_BY_CLIENT' }],
  }), /request failures/u);
  assert.throws(() => assertWebObservationsClean({
    ...restart, requests: [{ ...request, at: afterRestart }],
  }), /request failures/u);
  assert.throws(() => assertWebObservationsClean({
    ...restart, requests: [{ ...request, origin: client.origin }],
  }), /request failures/u);
});

test('only the exact Jellyfin Web bitrate probes can be checked for startup recovery', () => {
  const origin = 'http://127.0.0.1:8096';
  const matches = (path: string, method = 'GET') => isNetworkProbe(origin, method, new URL(path, origin));
  assert.ok(matches('/System/Endpoint'));
  for (const size of [500000, 1000000, 3000000]) assert.ok(matches('/Playback/BitrateTest?Size=' + size));
  assert.equal(matches('/System/Endpoint', 'POST'), false);
  for (const path of ['http://127.0.0.1:8097/System/Endpoint', '/System/Endpoint?extra=1', '/System/Info',
    '/Playback/BitrateTest', '/Playback/BitrateTest?Size=500000&Size=1', '/Playback/BitrateTest?Size=1']) {
    assert.equal(matches(path), false, path);
  }
});

test('D14-11: responseContract detail mode preserves ProblemDetails on 4xx/5xx responses', () => {
  const keyById = new Map([['11111111111111111111111111111111', 'movieA']] satisfies [unknown, unknown][]);
  const missing = observationVariants(responseContract({
    status: 404,
    contentType: 'application/problem+json; charset=utf-8',
    body: { status: 404, title: 'Not Found', type: 'https://tools.ietf.org/html/rfc9110#section-15.5.5', traceId: 'abc' },
    bodyText: '{"status":404}',
  }, keyById, { detail: true }));
  assert.equal(missing.status, 404);
  assert.equal(missing.key, null);
  assert.ok(missing.problem);
  assert.equal(fixtureValue(missing.problem, "status"), 404);
  assert.equal(fixtureValue(missing.problem, "title"), 'Not Found');

  const ok = observationVariants(responseContract({
    status: 200,
    contentType: 'application/json; charset=utf-8',
    body: { Id: '11111111111111111111111111111111', Name: 'Movie A', Tags: ['x'] },
  }, keyById, { detail: true }));
  assert.equal(ok.key, 'movieA');
  assert.equal(ok.problem, null);
});
