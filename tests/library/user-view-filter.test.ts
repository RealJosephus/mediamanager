import assert from 'node:assert/strict';
import test from 'node:test';
import { EMPTY_ID } from '../../src/library/records.js';
import { hasFilters, parseQuery } from '../../src/library/query.js';
import { locationFilter } from '../../src/library/location-filter.js';
import { nativeUserViewFilterQuery } from '../../src/library/postgres-user-view-menu-query.js';
import { userViewQueryPlan } from '../../src/library/user-view-query.js';
import { buildPostgresItemPageQuery } from '../../src/database/postgres-item-query.js';

const mockDb = { dialect: 'postgres' as const, schemaName: 'public' };
const id = (number: number) => `97000000-0000-0000-0000-${String(number).padStart(12, '0')}`;

test('UserView query parsing ignores unbound IsFolder, keeps Filters=IsFolder, and validates image types', () => {
  for (const IsFolder of ['true', 'false', 'invalid']) assert.deepEqual(parseQuery({ IsFolder }), {});
  assert.deepEqual(parseQuery({ Filters: 'IsFolder' }), { filters: ['IsFolder'], isfolder: true });
  assert.deepEqual(parseQuery({ ImageTypes: 'primary' }), { imagetypes: ['Primary'] });
  assert.deepEqual(parseQuery({ ImageTypes: '0,Backdrop' }), { imagetypes: ['Primary', 'Backdrop'] });
  assert.deepEqual(parseQuery({ ImageTypes: '99' }), { imagetypes: ['99'] });
});

test('Jellyfin item filters and media types accept their numeric enum values and spaces in lists', () => {
  for (const [value, name] of Object.entries({ 1: 'IsFolder', 2: 'IsNotFolder', 3: 'IsUnplayed', 4: 'IsPlayed',
    5: 'IsFavorite', 7: 'IsResumable', 8: 'Likes', 9: 'Dislikes', 10: 'IsFavoriteOrLikes' })) {
    assert.deepEqual(parseQuery(new URLSearchParams({ Filters: value })), parseQuery({ Filters: name }));
  }
  assert.deepEqual(parseQuery({ Filters: '5, IsPlayed', MediaTypes: '1, 2,3,4' }),
    parseQuery({ Filters: 'IsFavorite,IsPlayed', MediaTypes: 'Video,Audio,Photo,Book' }));
  assert.throws(() => parseQuery({ Filters: '3, IsPlayed' }), /Conflicting filters/);
});

test('location selectors dispatch only when the controller assigns IsVirtualItem', () => {
  const all = 'FileSystem,Remote,Virtual,Offline';
  for (const raw of [{ ExcludeLocationTypes: 'Remote,Offline' }, { LocationTypes: all },
    { LocationTypes: all, ExcludeLocationTypes: 'FileSystem' }]) {
    const query = parseQuery(raw);
    assert.equal(locationFilter(query), undefined);
    assert.equal(hasFilters(query), false);
  }
  for (const [raw, virtual] of [
    [{ ExcludeLocationTypes: 'Virtual' }, false],
    [{ LocationTypes: all, ExcludeLocationTypes: 'Virtual' }, false],
    [{ LocationTypes: 'Remote,Offline' }, false],
    [{ LocationTypes: 'Remote,Virtual', ExcludeLocationTypes: 'Virtual' }, true],
    [{ LocationTypes: '2' }, true],
  ] as const) {
    const query = parseQuery(raw);
    assert.equal(locationFilter(query), virtual);
    assert.equal(hasFilters(query), true);
    const folder = nativeUserViewFilterQuery({ ...query, ismissing: !virtual }, true);
    assert.equal(locationFilter(folder), virtual);
    assert.equal(Object.hasOwn(folder, 'ismissing'), false);
  }
  assert.equal(hasFilters(parseQuery({ LocationTypes: all, IsMissing: false })), true);
});

test('PostgreSQL UserView memory-filter SQL enforces direct image rows, favorite/resume predicates, and lazy selector checks', () => {
  const imagePlan = buildPostgresItemPageQuery(mockDb, parseQuery({ ImageTypes: '0,Backdrop' }), {
    memoryUserViewFilter: true,
    userId: id(999),
  });
  assert.match(imagePlan.text, /"BaseItemImageInfos"/u);
  assert.doesNotMatch(imagePlan.text, /"AncestorIds".*"BaseItemImageInfos"/su);

  const favPlan = buildPostgresItemPageQuery(mockDb, parseQuery({ Filters: 'IsFavoriteOrLikes' }), {
    memoryUserViewFilter: true,
    userId: id(999),
  });
  assert.match(favPlan.text, /"IsFavorite"/u);

  const resumePlan = buildPostgresItemPageQuery(mockDb, parseQuery({ Filters: 'IsResumable' }), {
    memoryUserViewFilter: true,
    userId: id(999),
  });
  assert.match(resumePlan.text, /"PlaybackPositionTicks"/u);

  const emptyGenrePlan = buildPostgresItemPageQuery(mockDb, parseQuery({ GenreIds: EMPTY_ID }), {
    memoryUserViewFilter: true,
    userId: id(999),
  });
  assert.ok(emptyGenrePlan.text.length > 0);
});

test('userViewQueryPlan rejects prototype-chain ViewType names safely (D07B-04)', () => {
  const user = { Id: id(999), Policy: {} };
  const state = { items: [], byId: new Map() };
  for (const dangerousType of ['constructor', '__proto__', 'toString', 'valueOf']) {
    const view = { Id: id(1), Type: 'UserView', ViewType: dangerousType, IsFolder: true };
    const query: ReturnType<typeof parseQuery> = {};
    const plan = userViewQueryPlan(query, view, state, user);
    assert.equal(plan.memoryView, true);
    assert.equal(query.includeitemtypes, undefined);
  }
});
