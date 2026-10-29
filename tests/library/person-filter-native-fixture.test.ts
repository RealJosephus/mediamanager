import { fixtureValue } from '../helpers/required-fixture.ts';


import { validationFileUrl } from '../../tools/validation/paths.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const inputUrl = validationFileUrl('./fixtures/person-filters/input.json', import.meta.url);
const nativeUrl = validationFileUrl('./fixtures/person-filters/native.json', import.meta.url);
const inputBytes = await readFile(inputUrl);
const input = JSON.parse(inputBytes.toString('utf8'));
const native = JSON.parse(await readFile(nativeUrl, 'utf8'));
const cases = new Map(native.cases.map((entry: { name: unknown }) => [entry.name, entry] as const));
const itemByKey = new Map(input.items.map((item: { key: unknown }) => [item.key, item] as const));
const idKey = (value: unknown) => String(value).replaceAll('-', '').toLowerCase();

test('frozen person-filter fixture is complete, endpoint-pinned, and linked to its exact input', () => {
  assert.equal(native.schemaVersion, 1);
  assert.equal(native.frozenJellyfin, true);
  assert.equal(native.sourceEvidence, '.test-input/evidence/person-sortname-memory-default-frozen-v1/native-contract.json');
  assert.deepEqual(native.endpoints, ['/Items', '/Users/{userId}/Items']);
  assert.equal(native.fixtureInputSha256, createHash('sha256').update(inputBytes).digest('hex'));
  assert.equal(native.cases.length, 62);
  assert.equal(native.cases.length, input.cases.length);
  assert.equal(cases.size, input.cases.length);
  // Explicit overrides agree with the recorder's raw lower-case input.
  for (const item of input.items) if (Object.hasOwn(item, 'cleanName')) {
    assert.equal(item.cleanName, item.name.toLowerCase(), item.key + ': native CleanName input');
  }

  for (const entry of native.cases) {
    const source = input.cases.find((candidate: { name: unknown }) => candidate.name === entry.name);
    assert.ok(source, entry.name);
    assert.equal(entry.query, source.query, entry.name);
    assert.deepEqual(entry.scope, source.scope, entry.name);
    assert.equal(entry.auth, source.auth ?? 'user', entry.name);
    assert.deepEqual(entry.endpoints, source.endpoints ?? ['items', 'legacy'], entry.name);
    if (entry.name.startsWith('person-sortname-')) {
      assert.equal(entry.sortBy, source.sortBy, entry.name);
      assert.equal(entry.omitSortBy, source.omitSortBy, entry.name);
      assert.equal(entry.fields, source.fields, entry.name);
    }
    const expectedStatus = source.expectedStatus ?? 200;
    assert.equal(entry.status, expectedStatus, entry.name);
    assert.equal(entry.contentType, expectedStatus === 200 ? 'application/json; charset=utf-8' : 'text/plain', entry.name);
    assert.equal(entry.problem, null, entry.name);
    if (expectedStatus !== 200) {
      assert.equal(entry.totalRecordCount, null, entry.name);
      assert.deepEqual(entry.keys, [], entry.name);
      assert.deepEqual(entry.ids, [], entry.name);
      assert.deepEqual(entry.orderedKeys, [], entry.name);
      assert.deepEqual(entry.sortNames, [], entry.name);
      assert.equal(entry.errorText, 'Error processing request.', entry.name);
      continue;
    }
    const eligible = source.parentKey
      ? input.items.filter((item: { parentId: unknown }) => item.parentId === fixtureValue(itemByKey.get(source.parentKey), "id")).map((item: { key: unknown }) => item.key)
      : entry.scope;
    assert.ok(entry.keys.every((key: unknown) => eligible.includes(key)), entry.name);
    assert.deepEqual(entry.ids, entry.keys.map((key: unknown) => idKey((itemByKey.get(key) as Record<string, unknown>).id)).sort(), entry.name);
    const expectedCount = entry.name === 'user-group-count-before-page' ? 2
      : entry.name.startsWith('person-sortname-') ? 6 : entry.keys.length;
    assert.equal(entry.totalRecordCount, expectedCount, entry.name);
  }
});

test('Person SortName HTTP fixture pins repository and memory ordering, paging, and DTO values', () => {
  const order = ['sortA2', 'sortTail', 'sortThe2', 'sortEmile', 'sortChinese', 'sortMath2'];
  const page = order.slice(1, 4);
  for (const mode of ['repository', 'memory']) {
    for (const [suffix, expected] of [['full', order], ['page', page]] satisfies [unknown, unknown][]) {
      const entry = cases.get(`person-sortname-${mode}-${suffix}`);
      assert.deepEqual((entry as Record<string, unknown>).orderedKeys, expected);
      assert.deepEqual((entry as Record<string, unknown>).sortNames, expected.map((key) => ({ key, value: (itemByKey.get(key) as Record<string, unknown>).sortName })));
      assert.equal((entry as Record<string, unknown>).totalRecordCount, 6);
      assert.equal((entry as Record<string, unknown>).fields, 'SortName');
      assert.deepEqual((entry as Record<string, unknown>).endpoints, ['items', 'legacy']);
    }
  }
});

test('Person sorting variants pin Name, descending, Ids fallback, and excess directions', () => {
  const full = ['sortA2', 'sortTail', 'sortThe2', 'sortEmile', 'sortChinese', 'sortMath2'];
  const reversed = [...full].reverse();
  const nameOrder = ['sortTail', 'sortA2', 'sortThe2', 'sortEmile', 'sortChinese', 'sortMath2'];
  for (const mode of ['repository', 'memory']) {
    for (const [suffix, order] of [['descending', reversed], ['name', nameOrder]] satisfies [unknown, unknown][]) {
      const entry = cases.get(`person-sortname-${mode}-${suffix}`);
      assert.deepEqual((entry as Record<string, unknown>).orderedKeys, order);
      assert.deepEqual((entry as Record<string, unknown>).sortNames, order.map((key) => ({ key, value: (itemByKey.get(key) as Record<string, unknown>).sortName })));
      assert.equal((entry as Record<string, unknown>).totalRecordCount, 6);
      assert.deepEqual((entry as Record<string, unknown>).endpoints, ['items', 'legacy']);
    }
  }
  assert.equal((cases.get('person-sortname-repository-name') as Record<string, unknown>).sortBy, 'Name');
  assert.equal((cases.get('person-sortname-memory-name') as Record<string, unknown>).sortBy, 'Name');
  const requested = ['sortThe2', 'sortA2', 'sortEmile', 'sortChinese', 'sortMath2', 'sortTail'];
  assert.deepEqual((cases.get('person-sortname-repository-no-order') as Record<string, unknown>).orderedKeys, requested);
  assert.deepEqual((cases.get('person-sortname-repository-no-order-page') as Record<string, unknown>).orderedKeys,
    ['sortThe2', 'sortEmile', 'sortTail']);
  for (const suffix of ['no-order', 'no-order-page']) {
    assert.equal((cases.get(`person-sortname-repository-${suffix}`) as Record<string, unknown>).omitSortBy, true);
    assert.equal((cases.get(`person-sortname-repository-${suffix}`) as Record<string, unknown>).totalRecordCount, 6);
  }
  assert.deepEqual((cases.get('person-sortname-memory-no-order') as Record<string, unknown>).orderedKeys, full);
  assert.deepEqual((cases.get('person-sortname-memory-no-order-page') as Record<string, unknown>).orderedKeys, full.slice(1, 4));
  for (const suffix of ['no-order', 'no-order-page']) {
    const entry = cases.get(`person-sortname-memory-${suffix}`);
    assert.equal((entry as Record<string, unknown>).omitSortBy, true);
    assert.equal((entry as Record<string, unknown>).totalRecordCount, 6);
    assert.deepEqual((entry as Record<string, unknown>).sortNames,
      (fixtureValue(entry, "orderedKeys") as unknown[]).map((key: unknown) => ({ key, value: (itemByKey.get(key) as Record<string, unknown>).sortName })));
  }
  for (const mode of ['repository', 'memory']) {
    const entry = cases.get(`person-sortname-${mode}-excess-directions`);
    assert.equal((entry as Record<string, unknown>).status, 400);
    assert.equal((entry as Record<string, unknown>).contentType, 'text/plain');
    assert.equal((entry as Record<string, unknown>).errorText, 'Error processing request.');
  }
});

test('Person is an exact case-sensitive name predicate with first-value scalar binding', () => {
  assert.deepEqual((cases.get('person-exact-name') as Record<string, unknown>).keys, ['aliceActor']);
  assert.deepEqual((cases.get('person-query-key-case-insensitive') as Record<string, unknown>).keys, ['aliceActor']);
  assert.deepEqual((cases.get('person-value-case-sensitive') as Record<string, unknown>).keys, ['lowercaseAlice']);
  assert.deepEqual((cases.get('person-unicode-and-space') as Record<string, unknown>).keys, ['unicodeCredit']);
  assert.deepEqual((cases.get('person-empty-no-filter') as Record<string, unknown>).keys, ['aliceActor', 'noCredit']);
  assert.deepEqual((cases.get('person-whitespace-no-filter') as Record<string, unknown>).keys, ['aliceActor', 'noCredit']);
  assert.deepEqual((cases.get('person-repeated-first-value') as Record<string, unknown>).keys, ['aliceActor', 'aliceBob']);
  assert.deepEqual((cases.get('person-repeated-first-empty') as Record<string, unknown>).keys, ['aliceActor', 'noCredit']);
});

test('PersonIds bridges BaseItem names to people and does not consume People ids directly', () => {
  assert.deepEqual((cases.get('person-id-name-bridge') as Record<string, unknown>).keys, ['aliceActor', 'aliceDirector']);
  assert.deepEqual((cases.get('person-id-is-not-people-id') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('person-id-non-person-same-name-bridge') as Record<string, unknown>).keys, ['aliceActor', 'aliceDirector']);
  assert.deepEqual((cases.get('person-id-missing-selector-matches-nothing') as Record<string, unknown>).keys, []);
});

test('PersonIds collection binding drops invalid values and distinguishes comma lists from occurrences', () => {
  assert.deepEqual((cases.get('person-ids-single-comma-or') as Record<string, unknown>).keys, ['aliceActor', 'bobDirector']);
  assert.deepEqual((cases.get('person-ids-invalid-only-drops-filter') as Record<string, unknown>).keys, ['aliceActor', 'noCredit']);
  assert.deepEqual((cases.get('person-ids-single-invalid-and-valid') as Record<string, unknown>).keys, ['aliceActor']);
  assert.deepEqual((cases.get('person-ids-repeated-values') as Record<string, unknown>).keys, ['aliceActor', 'bobDirector']);
  assert.deepEqual((cases.get('person-ids-repeated-occurrence-with-comma') as Record<string, unknown>).keys, ['bobDirector']);
  assert.deepEqual((cases.get('person-ids-empty-drops-filter') as Record<string, unknown>).keys, ['aliceActor', 'noCredit']);
  assert.deepEqual((cases.get('person-ids-whitespace-drops-filter') as Record<string, unknown>).keys, ['aliceActor', 'noCredit']);
  assert.deepEqual((cases.get('person-ids-query-key-case-insensitive') as Record<string, unknown>).keys, ['aliceActor']);
});

test('PersonIds HTTP binding exposes P/X Guid parsing only where occurrence splitting permits it', () => {
  assert.deepEqual((cases.get('person-ids-p-format') as Record<string, unknown>).keys, ['aliceActor']);
  assert.deepEqual((cases.get('person-ids-p-format-invalid-neighbor-drops-filter') as Record<string, unknown>).keys, ['aliceActor', 'noCredit']);
  assert.deepEqual((cases.get('person-ids-x-format') as Record<string, unknown>).keys, ['aliceActor', 'bobDirector']);
  assert.deepEqual((cases.get('person-ids-x-format-repeated-occurrence') as Record<string, unknown>).keys, ['aliceActor', 'bobDirector']);
  assert.deepEqual((cases.get('person-ids-x-format-invalid-neighbor-drops-filter') as Record<string, unknown>).keys, ['aliceActor', 'noCredit']);
});

test('PersonTypes is a raw exact string restriction only when Person or PersonIds is active', () => {
  assert.deepEqual((cases.get('person-types-alone-no-sql-predicate') as Record<string, unknown>).keys, ['aliceActor', 'noCredit']);
  assert.deepEqual((cases.get('person-with-actor-type') as Record<string, unknown>).keys, ['aliceActor', 'aliceBob']);
  assert.deepEqual((cases.get('person-with-director-type') as Record<string, unknown>).keys, ['aliceDirector']);
  assert.deepEqual((cases.get('person-type-value-case-sensitive') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('person-with-arbitrary-numeric-type') as Record<string, unknown>).keys, ['numericType']);
  assert.deepEqual((cases.get('person-types-single-comma-union') as Record<string, unknown>).keys, ['aliceActor', 'aliceDirector']);
  assert.deepEqual((cases.get('person-types-repeated-values') as Record<string, unknown>).keys, ['aliceActor', 'aliceDirector']);
  assert.deepEqual((cases.get('person-types-repeated-comma-is-literal') as Record<string, unknown>).keys, ['aliceWriter', 'compositeType']);
  assert.deepEqual((cases.get('person-types-empty-does-not-restrict') as Record<string, unknown>).keys, ['aliceActor', 'aliceDirector']);
  assert.deepEqual((cases.get('person-types-whitespace-restricts-empty-string') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('person-types-query-key-case-insensitive') as Record<string, unknown>).keys, ['aliceActor']);
});

test('Person and PersonIds are independent AND predicates and PersonTypes restricts both', () => {
  assert.deepEqual((cases.get('person-ids-with-type') as Record<string, unknown>).keys, ['aliceDirector']);
  assert.deepEqual((cases.get('person-and-person-id-use-independent-and') as Record<string, unknown>).keys, ['aliceBob']);
  assert.deepEqual((cases.get('person-and-person-id-types-apply-to-both') as Record<string, unknown>).keys, []);
});

test('person predicates do not propagate through ancestors, linked parents, versions, or owners', () => {
  assert.deepEqual((cases.get('person-filter-does-not-propagate-to-ancestors') as Record<string, unknown>).keys, ['ancestorChild']);
  assert.deepEqual((cases.get('person-filter-does-not-propagate-to-linked-parent') as Record<string, unknown>).keys, ['linkedChild']);
  assert.deepEqual((cases.get('person-filter-does-not-expand-alternate-to-primary') as Record<string, unknown>).keys, []);
  assert.deepEqual((cases.get('person-filter-does-not-include-owned-item') as Record<string, unknown>).keys, []);
});

test('user identity controls grouping while total count remains pre-page', () => {
  assert.deepEqual((cases.get('user-person-presentation-grouping') as Record<string, unknown>).keys, ['groupFirst']);
  assert.deepEqual((cases.get('user-group-count-before-page') as Record<string, unknown>).keys, ['aliceActor']);
  assert.equal((cases.get('user-group-count-before-page') as Record<string, unknown>).totalRecordCount, 2);
  assert.deepEqual((cases.get('api-key-person-does-not-group-modern') as Record<string, unknown>).keys, ['groupFirst', 'groupSecond']);
  assert.deepEqual((cases.get('api-key-person-modern-with-user-id') as Record<string, unknown>).keys, ['groupFirst']);
  assert.deepEqual((cases.get('api-key-person-legacy-route') as Record<string, unknown>).keys, ['groupFirst']);
});
