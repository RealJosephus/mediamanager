import { fixtureValue } from '../helpers/required-fixture.ts';

import { validationFileUrl } from '../../tools/validation/paths.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const inputUrl = validationFileUrl('./fixtures/video-property-filters/input.json', import.meta.url);
const nativeUrl = validationFileUrl('./fixtures/video-property-filters/native.json', import.meta.url);
const inputBytes = await readFile(inputUrl);
const input = JSON.parse(inputBytes.toString('utf8'));
const native = JSON.parse(await readFile(nativeUrl, 'utf8'));
const cases = new Map(native.cases.map((entry: { name: unknown }) => [entry.name, entry] as const));
const itemByKey = new Map(input.items.map((item: { key: unknown }) => [item.key, item] as const));
const idKey = (value: unknown) => String(value).replaceAll('-', '').toLowerCase();

test('frozen video-property fixture is complete, endpoint-pinned, and linked to its exact input', () => {
  assert.equal(native.schemaVersion, 1);
  assert.equal(native.frozenJellyfin, true);
  assert.equal(native.sourceEvidence, '.test-input/evidence/video-property-filters-native-v2/native-contract.json');
  assert.deepEqual(native.endpoints, ['/Items', '/Users/{userId}/Items']);
  assert.equal(native.fixtureInputSha256, createHash('sha256').update(inputBytes).digest('hex'));
  assert.equal(native.cases.length, input.cases.length);
  assert.equal(cases.size, input.cases.length);
  for (const entry of native.cases) {
    const source = input.cases.find((candidate: { name: unknown }) => candidate.name === entry.name);
    assert.ok(source, entry.name);
    assert.equal(entry.query, source.query, entry.name);
    assert.deepEqual(entry.scope, source.scope, entry.name);
    assert.equal(entry.auth, source.auth ?? 'user', entry.name);
    assert.deepEqual(entry.endpoints, source.endpoints ?? ['items', 'legacy'], entry.name);
    assert.ok(entry.keys.every((key: unknown) => entry.scope.includes(key)), entry.name);
    assert.deepEqual(entry.ids, entry.keys.map((key: unknown) => idKey((itemByKey.get(key) as Record<string, unknown>).id)).sort(), entry.name);
    assert.equal(entry.contentType, 'application/json; charset=utf-8', entry.name);
    if (entry.status === 200) {
      assert.equal(entry.totalRecordCount, entry.keys.length, entry.name);
      assert.equal(entry.problem, null, entry.name);
    } else {
      assert.equal(entry.status, 400, entry.name);
      assert.equal(entry.totalRecordCount, null, entry.name);
      assert.deepEqual(entry.ids, [], entry.name);
      assert.deepEqual(entry.keys, [], entry.name);
      assert.equal(entry.problem.status, 400, entry.name);
      assert.equal(Object.hasOwn(entry.problem, 'traceId'), false, entry.name);
    }
  }
});

test('Is3D is raw case-sensitive substring presence, including null, nested keys, and string values', () => {
  assert.deepEqual((cases.get('is3d-true-key-presence') as Record<string, unknown>).keys, ['threeD', 'threeDNull']);
  assert.deepEqual((cases.get('is3d-false-key-absence') as Record<string, unknown>).keys, ['lowercase3dKey', 'notThreeD']);
  assert.deepEqual((cases.get('is3d-nested-key-substring-matches') as Record<string, unknown>).keys, ['nested3d']);
  assert.deepEqual((cases.get('is3d-string-value-substring-matches') as Record<string, unknown>).keys, ['stringText3d']);
  assert.deepEqual((cases.get('is3d-and-video-type-intersect') as Record<string, unknown>).keys, ['threeD']);
});

test('VideoTypes matches exact raw VideoType or IsoType string fragments', () => {
  assert.deepEqual((cases.get('video-type-single-name') as Record<string, unknown>).keys, ['dvd']);
  assert.deepEqual((cases.get('video-type-name-case-insensitive') as Record<string, unknown>).keys, ['bluRay']);
  assert.deepEqual((cases.get('video-type-single-comma-union') as Record<string, unknown>).keys, ['dvd', 'videoFile']);
  assert.deepEqual((cases.get('video-type-isotype-also-matches') as Record<string, unknown>).keys, ['dvd', 'isoTypeDvd']);
  assert.deepEqual((cases.get('video-type-null-value-does-not-match') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('video-type-data-value-is-case-sensitive') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('video-type-data-key-is-case-sensitive') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('video-type-spaced-json-does-not-match') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('video-type-nested-substring-matches') as Record<string, unknown>).keys, ['nestedDvd']);
  assert.deepEqual((cases.get('video-type-json-number-does-not-match-name') as Record<string, unknown>).keys, []);
});

test('VideoTypes binder distinguishes a single comma list from repeated occurrences', () => {
  assert.deepEqual((cases.get('binding-video-types-empty') as Record<string, unknown>).keys, ['dvd', 'videoFile']);
  assert.deepEqual((cases.get('binding-video-types-comma-empty') as Record<string, unknown>).keys, ['dvd', 'videoFile']);
  assert.deepEqual((cases.get('binding-video-types-whitespace') as Record<string, unknown>).keys, ['dvd', 'videoFile']);
  assert.deepEqual((cases.get('binding-video-types-invalid-only') as Record<string, unknown>).keys, ['dvd', 'videoFile']);
  assert.deepEqual((cases.get('binding-video-types-single-invalid-and-valid') as Record<string, unknown>).keys, ['dvd']);
  assert.deepEqual((cases.get('binding-video-types-repeated-values') as Record<string, unknown>).keys, ['dvd', 'videoFile']);
  assert.deepEqual((cases.get('binding-video-types-repeated-first-has-comma') as Record<string, unknown>).keys, ['bluRay', 'dvd']);
  assert.deepEqual((cases.get('binding-video-types-repeated-second-has-comma') as Record<string, unknown>).keys, ['bluRay', 'videoFile']);
  assert.deepEqual((cases.get('binding-video-types-repeated-invalid-and-valid') as Record<string, unknown>).keys, ['dvd']);
});

test('VideoType enum binding accepts names, undefined Int32 values, and unsigned hex two-complement forms', () => {
  assert.deepEqual((cases.get('binding-video-types-numeric-zero') as Record<string, unknown>).keys, ['videoFile']);
  assert.deepEqual((cases.get('binding-video-types-numeric-one') as Record<string, unknown>).keys, ['iso']);
  assert.deepEqual((cases.get('binding-video-types-numeric-two') as Record<string, unknown>).keys, ['dvd']);
  assert.deepEqual((cases.get('binding-video-types-numeric-three') as Record<string, unknown>).keys, ['bluRay']);
  assert.deepEqual((cases.get('binding-video-types-numeric-undefined-four') as Record<string, unknown>).keys, ['numeric4']);
  assert.deepEqual((cases.get('binding-video-types-numeric-negative-one') as Record<string, unknown>).keys, ['negative1']);
  assert.deepEqual((cases.get('binding-video-types-numeric-int32-max') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('binding-video-types-decimal-int32-min') as Record<string, unknown>).keys, ['numericIntMin']);
  assert.deepEqual((cases.get('binding-video-types-hex') as Record<string, unknown>).keys, ['dvd']);
  assert.deepEqual((cases.get('binding-video-types-hash-hex') as Record<string, unknown>).keys, ['dvd']);
  assert.deepEqual((cases.get('binding-video-types-hex-int32-sign-bit') as Record<string, unknown>).keys, ['numericIntMin']);
  assert.deepEqual((cases.get('binding-video-types-hex-uint32-max') as Record<string, unknown>).keys, ['negative1']);
  assert.deepEqual((cases.get('binding-video-types-positive-signed-hex') as Record<string, unknown>).keys, ['dvd']);
  assert.deepEqual((cases.get('binding-video-types-numeric-int32-overflow') as Record<string, unknown>).keys, ['notThreeD']);
  assert.deepEqual((cases.get('binding-video-types-numeric-negative-overflow') as Record<string, unknown>).keys, ['notThreeD']);
  assert.deepEqual((cases.get('binding-video-types-hex-uint32-overflow') as Record<string, unknown>).keys, ['videoFile']);
  assert.deepEqual((cases.get('binding-video-types-negative-signed-hex') as Record<string, unknown>).keys, ['videoFile']);
});

test('folder-aware filtering uses ancestor closure and one linked hop without propagating a link match', () => {
  assert.deepEqual((cases.get('ancestor-video-type-transitive') as Record<string, unknown>).keys, ['ancestorChild', 'ancestorRoot']);
  assert.deepEqual((cases.get('ancestor-is3d-transitive') as Record<string, unknown>).keys, ['ancestorChild', 'ancestorRoot']);
  assert.deepEqual((cases.get('ancestor-is3d-false-excludes-folders') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('linked-media-video-type-one-hop') as Record<string, unknown>).keys, ['linkedBox']);
  assert.deepEqual((cases.get('linked-media-is3d-one-hop') as Record<string, unknown>).keys, ['linkedBox']);
  assert.deepEqual((cases.get('linked-childtype-one-still-matches') as Record<string, unknown>).keys, ['linkedAltTypeBox']);
  assert.deepEqual((cases.get('linked-folder-matches-own-descendant') as Record<string, unknown>).keys, ['linkedFolder']);
  assert.deepEqual((cases.get('linked-grandparent-does-not-chain-video-type') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('linked-grandparent-does-not-chain-is3d') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('linked-inner-box-matches-direct-child') as Record<string, unknown>).keys, ['linkedInnerBox']);
  assert.deepEqual((cases.get('linked-match-does-not-propagate-to-ordinary-ancestor') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('linked-is3d-does-not-propagate-to-ordinary-ancestor') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('folder-can-satisfy-filters-with-different-descendants') as Record<string, unknown>).keys, ['splitDescendantFolder']);
});

test('video-property filters do not expand primary versions but do expose matching owned and alternate rows', () => {
  assert.deepEqual((cases.get('version-primary-does-not-expand-video-type') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('version-alternate-matches-video-type') as Record<string, unknown>).keys, ['versionAlternate']);
  assert.deepEqual((cases.get('version-primary-does-not-expand-is3d') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('version-alternate-matches-is3d') as Record<string, unknown>).keys, ['versionAlternate']);
  assert.deepEqual((cases.get('video-type-filter-includes-owned-item') as Record<string, unknown>).keys, ['ownedVideo']);
  assert.deepEqual((cases.get('is3d-filter-includes-owned-item') as Record<string, unknown>).keys, ['ownedVideo']);
  assert.deepEqual((cases.get('is3d-false-includes-owned-item') as Record<string, unknown>).keys, ['ownedNotThreeD']);
  assert.deepEqual((cases.get('is3d-false-includes-alternate-row') as Record<string, unknown>).keys, ['versionFalseAlternate']);
  assert.deepEqual((cases.get('invalid-video-type-does-not-enable-owned-items') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('empty-is3d-does-not-enable-alternate-row') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('invalid-video-type-does-not-enable-alternate-row') as Record<string, unknown>).keys, []);
});

test('user grouping and API-key identity differ, including the legacy user-id route', () => {
  assert.deepEqual((cases.get('user-video-type-presentation-grouping') as Record<string, unknown>).keys, ['groupFirst']);
  assert.deepEqual((cases.get('api-key-video-type-does-not-group-modern') as Record<string, unknown>).keys, ['groupFirst', 'groupSecond']);
  assert.deepEqual((cases.get('api-key-video-type-legacy-route') as Record<string, unknown>).keys, ['groupFirst']);
  assert.deepEqual((cases.get('user-is3d-presentation-grouping') as Record<string, unknown>).keys, ['groupFirst']);
  assert.deepEqual((cases.get('api-key-is3d-does-not-group-modern') as Record<string, unknown>).keys, ['groupFirst', 'groupSecond']);
});

test('Is3D scalar binding takes the first value and emits canonical validation problems', () => {
  assert.deepEqual((cases.get('binding-is3d-case-insensitive') as Record<string, unknown>).keys, ['threeD']);
  assert.deepEqual((cases.get('binding-is3d-empty') as Record<string, unknown>).keys, ['notThreeD', 'threeD']);
  assert.deepEqual((cases.get('binding-is3d-whitespace') as Record<string, unknown>).keys, ['notThreeD', 'threeD']);
  assert.deepEqual((cases.get('binding-is3d-repeated-first-empty') as Record<string, unknown>).keys, ['notThreeD', 'threeD']);
  assert.deepEqual((cases.get('binding-is3d-repeated-first-false') as Record<string, unknown>).keys, ['notThreeD']);
  assert.deepEqual((cases.get('binding-is3d-mixed-case-repeated-key') as Record<string, unknown>).keys, ['threeD']);
  assert.deepEqual((fixtureValue(cases.get('binding-is3d-invalid'), "problem") as Record<string, unknown>).errors,
    { is3D: ["The value '1' is not valid."] });
  assert.deepEqual((fixtureValue(cases.get('binding-is3d-repeated-first-invalid'), "problem") as Record<string, unknown>).errors,
    { is3D: ["The value '1,true' is not valid."] });
});
