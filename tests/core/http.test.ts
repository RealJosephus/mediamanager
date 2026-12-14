import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createTestRuntime } from '../helpers/runtime.ts';
import { parseLosslessJson, stringifyNativeJson, withNativeNulls, cloneNativeValue } from '../../src/core/json.js';
import { assertProjectedEqual } from '../comparison-observations.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase,
  postgresTestConnectionString } from '../database/postgres-fixture.ts';

test('lossless protocol integers survive parsing and native output omits null object fields',t=>{
  const value = parseLosslessJson('{"Ticks":9223372036854775807,"Null":null,"Values":[null,1]}') as { Ticks: bigint; Null: null; Values: Array<null | number> };
  assert.equal(value!.Ticks,9223372036854775807n);
  assertProjectedEqual(t,'Int64 and array null',stringifyNativeJson(value)!,'{"Ticks":9223372036854775807,"Values":[null,1]}',parseLosslessJson);
  assertProjectedEqual(t,'camel naming',stringifyNativeJson({URL:'x',UserId:'y',IsHD:true},{camel:true})!,'{"url":"x","userId":"y","isHD":true}',parseLosslessJson);
  assertProjectedEqual(t,'explicit native null',stringifyNativeJson(withNativeNulls({ChannelId:null,Overview:null},['ChannelId']))!, '{"ChannelId":null}',parseLosslessJson);
  assertProjectedEqual(t,'cloned dictionary',stringifyNativeJson(cloneNativeValue({NowPlayingItem:withNativeNulls({ChannelId:null,ProviderIds:new Map([['Tmdb','123']] satisfies [unknown, unknown][])},['ChannelId'])}))!, '{"NowPlayingItem":{"ChannelId":null,"ProviderIds":{"Tmdb":"123"}}}',parseLosslessJson);
});

test('native Dictionary entries retain spelling and null values under CamelCase DTO profiles',async()=>{
  const expected=await readFile(new URL('../fixtures/core/json-oracle.json',import.meta.url),'utf8');
  const actual=stringifyNativeJson({ProviderIds:new Map([['Tmdb','123'],['Imdb','tt'],['Missing',null]] satisfies [unknown, unknown][]),
    NullValue:null,Values:[null,1],URL:'x',UserId:'y',IsHD:true},{camel:true});
  assert.deepEqual(JSON.parse(actual!),JSON.parse(expected));
});

test('native HTTP JSON preserves string values, property and dictionary keys and integer tokens', t => {
  const text = '"<>&\'`中😀\\\n';
  const escaped = String.raw`\u0022\u003C\u003E\u0026\u0027\u0060\u4E2D\uD83D\uDE00\\\n`;
  const value = { [text]: text, Values: [text, null], Dictionary: new Map([[text, text], ['Null', null]] satisfies [unknown, unknown][]), Ticks: 9223372036854775807n };
  const output = stringifyNativeJson(value);
  assertProjectedEqual(t, 'JSON escaping', output!, '{"' + escaped + '":"' + escaped + '","Values":["' + escaped + '",null],"Dictionary":{"'
    + escaped + '":"' + escaped + '","Null":null},"Ticks":9223372036854775807}', parseLosslessJson);
  assert.deepEqual(parseLosslessJson(output!), { [text]: text, Values: [text, null], Dictionary: { [text]: text, Null: null }, Ticks: 9223372036854775807n });
});

test('HTTP keeps native culture data with fixed English messages and MediaManager identity', {
  skip: !postgresTestConnectionString,
}, async(t)=>{
  const database = await createPostgresTestDatabase(null, 'core_http_local');
  let application: Awaited<ReturnType<typeof createTestRuntime>>;
  t.after(async()=>{ await application?.close(); await dropPostgresTestDatabase(database); });
  application = await createTestRuntime({configuration:{UICulture:'en-US',MetadataCountryCode:'US',IsStartupWizardCompleted:false},
    database,serverId:'a'.repeat(32)});

  const cases: typeof import('../fixtures/http/localization-reference.json') = JSON.parse(await readFile(new URL('../fixtures/http/localization-reference.json',import.meta.url),'utf8'));
  const base = `http://127.0.0.1:${application.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`;
  for (const reference of cases) {
    const response = await fetch(base+reference.route,{headers:{'accept':'application/json','accept-language':reference.language}});
    assert.equal(response.status,reference.status,reference.route);
    for (const [key,value] of Object.entries(reference.headers)) assert.equal(response.headers.get(key),key === 'content-language' ? 'en-US' : value,reference.route);
    let expected = parseLosslessJson(reference.body);
    if (reference.route === '/System/Ping') expected = 'MediaManager';
    if (reference.route.endsWith('/Cultures')) {
      // The pinned server assigns distinct Web option values after the historical recording.
      assert.ok(Array.isArray(expected));
      const variants = new Set(['ze', 'zh-hk', 'zh-cn', 'zh-tw', 'pt-br', 'pt-pt', 'es-419']);
      for (const item of expected) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const code = item.TwoLetterISOLanguageName;
        if (typeof code !== 'string' || !variants.has(code)) continue;
        assert.ok(Array.isArray(item.ThreeLetterISOLanguageNames));
        item.ThreeLetterISOLanguageNames.unshift(code);
        item.ThreeLetterISOLanguageName = code;
        variants.delete(code);
      }
      assert.equal(variants.size, 0);
    }
    if (reference.route.endsWith('/Options')) {
      assert.ok(Array.isArray(expected));
      expected = expected.filter(item => item !== null && typeof item === 'object' && 'Value' in item && item.Value === 'en-US');
    }
    assert.deepEqual(await response.json(),expected,reference.route+' '+reference.language);
  }
  for (const method of ['GET', 'POST']) {
    const ping = await fetch(base + '/System/Ping', { method, headers: { Accept: 'Application/JSON' } });
    assert.equal(ping.status, 200);
    assert.equal(ping.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(await ping.text(), '"MediaManager"');
  }
  const validCultures = await fetch(base + '/Localization/Cultures');
  assert.equal(validCultures.status, 200);
  application.localization.serverCulture = 'invalid--locale';
  const recoveredCultures = await fetch(base + '/Localization/Cultures');
  assert.equal(recoveredCultures.status, 200);
  assert.deepEqual(await recoveredCultures.json(), await validCultures.json());
});

test('real authentication protects routes and missing routes never fabricate a result', {
  skip: !postgresTestConnectionString,
}, async(t)=>{
  const database = await createPostgresTestDatabase(null, 'core_http_auth');
  let application: Awaited<ReturnType<typeof createTestRuntime>>;
  t.after(async()=>{ await application?.close(); await dropPostgresTestDatabase(database); });
  application = await createTestRuntime({configuration:{IsStartupWizardCompleted:true},
    database,serverId:'a'.repeat(32)});

  const base = `http://127.0.0.1:${application.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`;
  assert.equal((await fetch(base+'/Localization/Countries')).status,401);
  assert.equal((await fetch(base+'/Items')).status,401);
  assert.equal((await fetch(base+'/MissingEndpoint')).status,404);
});
