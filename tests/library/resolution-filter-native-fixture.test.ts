import { fixtureValue } from '../helpers/required-fixture.ts';


import { validationFileUrl } from '../../tools/validation/paths.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const inputUrl = validationFileUrl('./fixtures/resolution-filters/input.json', import.meta.url);
const nativeUrl = validationFileUrl('./fixtures/resolution-filters/native.json', import.meta.url);
const inputBytes = await readFile(inputUrl);
const input = JSON.parse(inputBytes.toString('utf8'));
const native = JSON.parse(await readFile(nativeUrl, 'utf8'));
const cases = new Map(native.cases.map((entry: { name: unknown }) => [entry.name, entry] as const));

test('frozen resolution-filter fixture is complete, internally linked, and input-hash pinned', () => {
  assert.equal(native.schemaVersion, 1);
  assert.equal(native.frozenJellyfin, true);
  assert.equal(native.sourceEvidence, '.test-input/evidence/continuation-20260927/resolution-filter-native-v3/native-contract.json');
  assert.deepEqual(native.endpoints, ['/Items', '/Users/{userId}/Items']);
  assert.equal(native.fixtureInputSha256, createHash('sha256').update(inputBytes).digest('hex'));
  assert.equal(native.cases.length, input.cases.length);
  assert.equal(cases.size, input.cases.length);
  const itemKeys = new Set(input.items.map((item: { key: unknown }) => item.key));
  for (const entry of native.cases) {
    assert.ok(input.cases.some((candidate: { name: unknown; query: unknown; scope: unknown; auth: string; endpoints: string[] }) => candidate.name === entry.name
      && candidate.query === entry.query
      && JSON.stringify(candidate.scope) === JSON.stringify(entry.scope)
      && (candidate.auth ?? 'user') === entry.auth
      && JSON.stringify(candidate.endpoints ?? ['items', 'legacy']) === JSON.stringify(entry.endpoints)), entry.name);
    assert.ok(entry.scope.every((key: unknown) => itemKeys.has(key)), entry.name);
    assert.ok(entry.keys.every((key: unknown) => entry.scope.includes(key)), entry.name);
    assert.equal(entry.contentType, 'application/json; charset=utf-8', entry.name);
    if (entry.status === 200) {
      assert.ok(entry.totalRecordCount >= entry.keys.length, entry.name);
      assert.equal(entry.problem, null, entry.name);
    } else {
      assert.equal(entry.status, 400, entry.name);
      assert.equal(entry.totalRecordCount, null, entry.name);
      assert.equal(entry.problem.status, 400, entry.name);
      assert.equal(Object.hasOwn(entry.problem, 'traceId'), false, entry.name);
    }
  }
});

test('frozen resolution buckets use inclusive 1200/3800x2100 boundaries and union flags', () => {
  assert.deepEqual((cases.get('bucket-sd') as Record<string, unknown>).keys, ['belowHd', 'sd']);
  assert.deepEqual((cases.get('bucket-hd') as Record<string, unknown>).keys, ['fullHd', 'hdBoundary']);
  assert.deepEqual((cases.get('bucket-4k') as Record<string, unknown>).keys, ['uhdHeightBoundary', 'uhdWidthBoundary']);
  assert.deepEqual((cases.get('is4k-false-alone') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('bucket-hd-or-4k') as Record<string, unknown>).keys, ['fullHd', 'hdBoundary', 'uhdHeightBoundary', 'uhdWidthBoundary']);
  assert.deepEqual((cases.get('bucket-sd-or-4k') as Record<string, unknown>).keys, ['belowHd', 'sd', 'uhdHeightBoundary', 'uhdWidthBoundary']);
});

test('frozen dimension bounds are inclusive and intersect when combined', () => {
  assert.deepEqual((cases.get('min-width-inclusive') as Record<string, unknown>).keys, ['fullHd', 'hdBoundary', 'uhdWidthBoundary']);
  assert.deepEqual((cases.get('max-width-inclusive') as Record<string, unknown>).keys, ['belowHd', 'hdBoundary']);
  assert.deepEqual((cases.get('min-height-inclusive') as Record<string, unknown>).keys, ['uhdHeightBoundary']);
  assert.deepEqual((cases.get('max-height-inclusive') as Record<string, unknown>).keys, ['fullHd']);
  assert.deepEqual((cases.get('dimension-range-intersection') as Record<string, unknown>).keys, ['fullHd', 'hdBoundary', 'uhdHeightBoundary']);
});

test('frozen filters classify the best alternate version while returning only the primary', () => {
  assert.deepEqual((cases.get('version-4k-bucket') as Record<string, unknown>).keys, ['version4kPrimary']);
  assert.deepEqual((cases.get('version-4k-excluded-from-sd') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('version-min-width') as Record<string, unknown>).keys, ['version4kPrimary']);
  assert.deepEqual((cases.get('version-max-width') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('version-min-height') as Record<string, unknown>).keys, ['version4kPrimary']);
  assert.deepEqual((cases.get('version-max-height') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('unprobed-primary-hd-by-version') as Record<string, unknown>).keys, ['versionHdPrimary']);
  assert.deepEqual((cases.get('unprobed-primary-sd-by-version') as Record<string, unknown>).keys, ['versionSdPrimary']);
  assert.deepEqual((cases.get('mixed-version-not-hd') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('mixed-version-is-4k') as Record<string, unknown>).keys, ['versionMixedPrimary']);
  assert.deepEqual((cases.get('tall-alternate-excludes-primary-from-sd') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('tall-alternate-makes-primary-4k') as Record<string, unknown>).keys, ['tall4kVersionPrimary']);
  assert.deepEqual((cases.get('split-alternates-satisfy-combined-minima') as Record<string, unknown>).keys, ['versionSplitPrimary']);
});

test('frozen bucket filters descend through ordinary and direct-linked children, unlike numeric bounds', () => {
  assert.deepEqual((cases.get('ordinary-folder-descendant-4k') as Record<string, unknown>).keys, ['descendantFolder']);
  assert.deepEqual((cases.get('ordinary-folder-dimension-does-not-descend') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('direct-linked-media-child-4k') as Record<string, unknown>).keys, ['linkedBoxSet']);
  assert.deepEqual((cases.get('direct-linked-dimension-does-not-descend') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('linked-folder-matches-own-grandchild') as Record<string, unknown>).keys, ['linkedGrandchildFolder']);
  assert.deepEqual((cases.get('linked-grandparent-does-not-traverse-folder') as Record<string, unknown>).keys, []);
});

test('frozen 720x2160 media is simultaneously SD by width and 4K by height', () => {
  assert.deepEqual((cases.get('tall-self-is-sd-by-width') as Record<string, unknown>).keys, ['tall4kSelf']);
  assert.deepEqual((cases.get('tall-self-is-also-4k-by-height') as Record<string, unknown>).keys, ['tall4kSelf']);
});

test('frozen user grouping precedes count and paging while API-key queries remain ungrouped', () => {
  assert.deepEqual((cases.get('user-presentation-grouping') as Record<string, unknown>).keys, ['groupFirst', 'groupThird']);
  assert.deepEqual((cases.get('user-grouping-before-count-and-pagination') as Record<string, unknown>).keys, ['groupThird']);
  assert.equal((cases.get('user-grouping-before-count-and-pagination') as Record<string, unknown>).totalRecordCount, 2);
  assert.deepEqual((cases.get('api-key-does-not-group-presentation-keys') as Record<string, unknown>).keys,
    ['groupFirst', 'groupSecond', 'groupThird']);
  assert.deepEqual((cases.get('api-key-does-not-group-presentation-keys') as Record<string, unknown>).endpoints, ['items']);
  assert.deepEqual((cases.get('bucket-filter-includes-owned-item') as Record<string, unknown>).keys, ['owner4k']);
  assert.deepEqual((cases.get('numeric-filter-keeps-owned-item-hidden') as Record<string, unknown>).keys, []);
});

test('frozen ASP.NET query binding preserves nullable, invalid, Int32, hex, and repeated-value edges', () => {
  assert.deepEqual((cases.get('binding-bool-case-insensitive') as Record<string, unknown>).keys, ['hdBoundary']);
  assert.deepEqual((cases.get('binding-empty-nullable-bool') as Record<string, unknown>).keys, ['hdBoundary', 'sd']);
  assert.deepEqual((cases.get('binding-empty-nullable-integer') as Record<string, unknown>).keys, ['hdBoundary', 'sd']);
  assert.deepEqual((cases.get('binding-whitespace-nullable-integer') as Record<string, unknown>).keys, ['hdBoundary', 'sd']);
  assert.equal((cases.get('binding-int32-max') as Record<string, unknown>).status, 200);
  assert.deepEqual((cases.get('binding-int32-min') as Record<string, unknown>).keys, ['hdBoundary', 'sd']);
  assert.deepEqual((cases.get('binding-hex-integer') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('binding-hash-hex-integer') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('binding-hex-int32-sign-bit') as Record<string, unknown>).keys, ['sd']);
  assert.deepEqual((cases.get('binding-hex-uint32-max') as Record<string, unknown>).keys, ['sd']);
  assert.deepEqual((cases.get('binding-repeated-integer') as Record<string, unknown>).keys, ['hdBoundary', 'uhdWidthBoundary']);
  assert.deepEqual((cases.get('binding-repeated-bool-first-empty') as Record<string, unknown>).keys, ['hdBoundary', 'sd']);
  assert.deepEqual((cases.get('binding-repeated-bool-first-valid') as Record<string, unknown>).keys, ['sd']);
  assert.deepEqual((cases.get('binding-mixed-case-repeated-key') as Record<string, unknown>).keys, ['sd']);
});

test('frozen validation problems use canonical parameter names and stable messages after trace removal', () => {
  const invalidBool = cases.get('binding-invalid-bool');
  assert.deepEqual((fixtureValue(invalidBool, "problem") as Record<string, unknown>).errors, { isHd: ["The value '1' is not valid."] });
  const repeatedBool = cases.get('binding-repeated-bool-first-invalid');
  assert.deepEqual((fixtureValue(repeatedBool, "problem") as Record<string, unknown>).errors, { isHd: ["The value '1,true' is not valid."] });
  for (const name of [
    'binding-invalid-integer',
    'binding-int32-overflow',
    'binding-floating-integer',
    'binding-negative-hex-integer',
    'binding-positive-hex-integer',
    'binding-hex-uint32-overflow',
    'binding-int32-negative-overflow'
  ]) {
    assert.deepEqual(Object.keys((fixtureValue(cases.get(name), "problem") as Record<string, unknown>).errors!), ['minWidth'], name);
    assert.match((fixtureValue(cases.get(name), "problem", "errors", "minWidth", 0) as string), /^The value '.+' is not valid\.$/u, name);
  }
});
