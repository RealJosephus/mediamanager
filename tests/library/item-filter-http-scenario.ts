import { requireFixture } from '../helpers/required-fixture.ts';
import type { PostgresQueryArguments } from '../../src/database/postgres-contracts.js';
import type { FilterFixture, FilterItem, FilterCase, FilterStream } from '../../tools/compat/item-filter-fixture.ts';

import { failureProperty } from '../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { appendFileSync, mkdirSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { quoteIdentifier, tableDefinition } from '../../src/database/model.js';
import { cleanValue, EMPTY_ID, idKey } from '../../src/library/records.js';
import { createUnstartedTestRuntime } from '../helpers/runtime.ts';
import { assertValidationOutputChild, validationOutputRoot } from '../../tools/validation/paths.ts';
import { observeExecutionPhase } from '../../tools/validation/execution-diagnostics.ts';
import { projectProblemSummary } from '../helpers/http-problem-summary.ts';
import { bindFixtureRequestBody, bindFixtureUserQuery } from '../helpers/fixture-input-binding.ts';
import { stableRows } from '../helpers/stable-rows.ts';

type FilterRuntime = Awaited<ReturnType<typeof createUnstartedTestRuntime>>;

type FilterUser = NonNullable<Awaited<ReturnType<FilterRuntime['users']['getUser']>>>;
type FilterResponse = { status: number; contentType: string | null; bodyText?: string; body?: ReturnType<typeof JSON.parse> };
interface FilterOptions<Fixture extends FilterFixture = FilterFixture> {
  dialect: string;
  fixture: Fixture;
  connectionString?: string;
  scenarioName: string;
  configuration?: Record<string, unknown>;
  fields?: string;
  captureOrder?: boolean;
  captureItems?: boolean;
  captureParentItems?: boolean;
  captureStartIndex?: boolean;
  captureTags?: boolean;
  captureOfficialRatings?: boolean;
  captureSortNames?: boolean;
  captureErrorText?: boolean;
  captureResponseBodies?: boolean;
  captureCaseRuntimeErrors?: boolean;
  trackUserData?: boolean;
  trackFilesystem?: boolean;
  trackSideEffectCase?: string | null;
  prepareInstance?: ((context: { programDataPath: string; database: PostgresDatabase }) => unknown) | null;
  prepareScenario?: ((context: Pick<FilterRuntime, 'users' | 'storage' | 'plugins'> & {
    database: PostgresDatabase; programDataPath: string; fixture: Fixture; user: FilterUser;
  }) => unknown) | null;
  prepareCase?: ((context: { testCase: Fixture['cases'][number]; runtime: FilterRuntime; database: PostgresDatabase; user: FilterUser }) => unknown) | null;
  afterEndpoint?: ((context: { testCase: Fixture['cases'][number]; endpoint: string; responses: FilterResponse[]; runtime: FilterRuntime; database: PostgresDatabase; user: FilterUser }) => unknown) | null;
  captureCaseStages?: boolean;
  captureEndpointStages?: boolean;
  captureShutdownState?: boolean;
  captureFilesystemDomains?: boolean;
  extraFilesystemDomains?: Record<string, string>;
  captureStateKeys?: string[];
  requestTimeoutMs?: number;
}

const observeCandidatePhase = <T>(phase: string, operation: () => T | Promise<T>) => observeExecutionPhase('postgres.consumer.' + phase, operation,
  { fixture: 'tests/library/item-filter-http-scenario.ts', ownerFixture: process.argv[1] });

function observeCandidateQueries(database: PostgresDatabase, scenarioName: string) {
  if (process.env.MEDIAMANAGER_TEST_QUERY_TIMINGS !== 'true'
    || !path.isAbsolute(process.env.MEDIAMANAGER_TEST_DIAGNOSTICS_ROOT ?? '')) return async () => {};
  const execute = database.client.query.bind(database.client), statements = new Map();
  database.client.query = async <Row extends object>(...args: PostgresQueryArguments) => {
    let observation;
    try {
      // Parameter values never enter this diagnostic. Literal projection and
      // truncation affect only its display, never the SQL sent to PostgreSQL.
      const descriptor = args[0] !== null && typeof args[0] === 'object'
        ? Object.getOwnPropertyDescriptor(args[0], 'text') : undefined;
      const text = typeof args[0] === 'string' ? args[0] : typeof descriptor?.value === 'string' ? descriptor.value : '<query object>';
      const shape = text.replaceAll(quoteIdentifier(database.schemaName), '"$candidate"')
        .replace(/'(?:[^']|'')*'/gu, "'?'").replace(/\s+/gu, ' ').trim();
      const key = createHash('sha256').update(shape).digest('hex');
      observation = statements.get(key);
      if (!observation) {
        observation = { shapeSha256: key, firstSqlSha256: createHash('sha256').update(text).digest('hex'),
          shape: shape.slice(0, 4096), caller: new Error('Candidate query observation').stack,
          calls: 0, failed: 0, elapsedMilliseconds: 0, maximumMilliseconds: 0 };
        statements.set(key, observation);
      }
    } catch { /* Query diagnostics cannot affect the real dispatch. */ }
    const started = performance.now();
    let failed = false;
    try { return await execute<Row>(...args); }
    catch (error) { failed = true; throw error; }
    finally {
      if (observation) {
        const elapsed = performance.now() - started;
        observation.calls++; observation.failed += Number(failed);
        observation.elapsedMilliseconds += elapsed;
        observation.maximumMilliseconds = Math.max(observation.maximumMilliseconds, elapsed);
      }
    }
  };
  return async () => {
    try {
      const filename = path.join(validationOutputRoot(), 'item-filter-sql-' + database.schemaName + '.json');
      assertValidationOutputChild(filename);
      await writeFile(filename, JSON.stringify({ scenarioName, schema: database.schemaName,
        scope: 'Query-hook timing observations only; arguments omitted, display literals projected. Concurrent or nested work may overlap. Consumer hooks may replace this observer. No query-count, timing, stack or diagnostic acceptance condition.',
        statements: [...statements.values()].sort((left, right) => right.elapsedMilliseconds - left.elapsedMilliseconds) }, null, 2) + '\n', { flag: 'wx' });
    } catch { /* The original operation and cleanup decide acceptance. */ }
  };
}

const typeNames: Record<string, string> = {
  Video: 'MediaBrowser.Controller.Entities.Video',
  AggregateFolder: 'MediaBrowser.Controller.Entities.AggregateFolder',
  Audio: 'MediaBrowser.Controller.Entities.Audio.Audio',
  AudioBook: 'MediaBrowser.Controller.Entities.AudioBook',
  Book: 'MediaBrowser.Controller.Entities.Book',
  CollectionFolder: 'MediaBrowser.Controller.Entities.CollectionFolder',
  Folder: 'MediaBrowser.Controller.Entities.Folder',
  Genre: 'MediaBrowser.Controller.Entities.Genre',
  LiveTvChannel: 'MediaBrowser.Controller.LiveTv.LiveTvChannel',
  LiveTvProgram: 'MediaBrowser.Controller.LiveTv.LiveTvProgram',
  BoxSet: 'MediaBrowser.Controller.Entities.Movies.BoxSet',
  Movie: 'MediaBrowser.Controller.Entities.Movies.Movie',
  Series: 'MediaBrowser.Controller.Entities.TV.Series',
  Season: 'MediaBrowser.Controller.Entities.TV.Season',
  Episode: 'MediaBrowser.Controller.Entities.TV.Episode',
  MusicAlbum: 'MediaBrowser.Controller.Entities.Audio.MusicAlbum',
  MusicArtist: 'MediaBrowser.Controller.Entities.Audio.MusicArtist',
  MusicGenre: 'MediaBrowser.Controller.Entities.Audio.MusicGenre',
  Studio: 'MediaBrowser.Controller.Entities.Studio',
  Person: 'MediaBrowser.Controller.Entities.Person',
  Playlist: 'MediaBrowser.Controller.Playlists.Playlist',
  PlaylistsFolder: 'Emby.Server.Implementations.Playlists.PlaylistsFolder',
  UserRootFolder: 'MediaBrowser.Controller.Entities.UserRootFolder',
  UserView: 'MediaBrowser.Controller.Entities.UserView',
  Year: 'MediaBrowser.Controller.Entities.Year',
};

const itemValueTypes: Record<string, number> = {
  Artist: 0,
  AlbumArtist: 1,
  Genre: 2,
  Studio: 3,
  Tags: 4,
};

const endpointNames = new Set(['items', 'legacy', 'detail']);
const authenticationKinds = new Set(['user', 'apiKey']);

function requiredKey(value: string, label: string) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be a non-empty string.`);
  return value;
}

function requiredId(value: unknown, label: string) {
  const normalized = idKey(value);
  if (!normalized) throw new TypeError(`${label} must be a non-empty id.`);
  return normalized;
}

function uniqueMap<Entry>(entries: readonly Entry[], { kind, key, normalize = value => value }: {
  kind: string; key: (entry: Entry, index: number) => string; normalize?: (value: string) => string;
}) {
  const result = new Map<string, Entry>();
  for (const [index, entry] of entries.entries()) {
    const value = key(entry, index);
    const normalized = normalize(value);
    if (result.has(normalized)) throw new Error(`Duplicate ${kind}: ${value}.`);
    result.set(normalized, entry);
  }
  return result;
}

export function validateFixture(fixture: FilterFixture) {
  if (!fixture || typeof fixture !== 'object') throw new TypeError('Fixture must be an object.');
  if (!Array.isArray(fixture.items) || fixture.items.length === 0) throw new TypeError('Fixture items must be a non-empty array.');
  if (!Array.isArray(fixture.cases)) throw new TypeError('Fixture cases must be an array.');
  for (const field of ['links', 'people', 'peopleLinks', 'itemValues', 'itemValueLinks', 'mediaStreams', 'images'] as const) {
    if (fixture[field] !== undefined && !Array.isArray(fixture[field])) {
      throw new TypeError(`Fixture ${field} must be an array.`);
    }
  }
  requiredId(fixture.userId, 'userId');
  const items = fixture.items;
  const itemByKey = uniqueMap(items, {
    kind: 'item key',
    key: (item, index) => requiredKey(item.key, `items[${index}].key`),
  });
  const itemById = uniqueMap(items, {
    kind: 'item id',
    key: (item, index) => requiredId(item.id, `items[${index}].id`),
  });
  const rootId = requiredId(fixture.rootId, 'rootId');
  if (!itemById.has(rootId)) throw new Error(`Unknown rootId: ${fixture.rootId}.`);

  const requireItemId = (value: string, label: string) => {
    const normalized = requiredId(value, label);
    if (!itemById.has(normalized)) throw new Error(`Unknown ${label}: ${value}.`);
    return itemById.get(normalized)!;
  };
  const requireItemKey = (value: string, label: string) => {
    requiredKey(value, label);
    if (!itemByKey.has(value)) throw new Error(`Unknown ${label}: ${value}.`);
    return itemByKey.get(value)!;
  };

  for (const [index, item] of items.entries()) {
    if (!Object.hasOwn(typeNames, item.type)) throw new Error(`Unknown items[${index}].type: ${item.type}.`);
    if (item.genresText !== undefined && item.genresText !== null && typeof item.genresText !== 'string') {
      throw new TypeError(`items[${index}].genresText must be a string or null.`);
    }
    if (item.studiosText !== undefined && item.studiosText !== null && typeof item.studiosText !== 'string') {
      throw new TypeError(`items[${index}].studiosText must be a string or null.`);
    }
    if (item.tagsText !== undefined && item.tagsText !== null && typeof item.tagsText !== 'string') {
      throw new TypeError(`items[${index}].tagsText must be a string or null.`);
    }
    if (item.officialRating !== undefined && item.officialRating !== null && typeof item.officialRating !== 'string') {
      throw new TypeError(`items[${index}].officialRating must be a string or null.`);
    }
    if (item.customRating !== undefined && item.customRating !== null && typeof item.customRating !== 'string') {
      throw new TypeError(`items[${index}].customRating must be a string or null.`);
    }
    if (item.dateLastSaved !== undefined && item.dateLastSaved !== null && typeof item.dateLastSaved !== 'string') {
      throw new TypeError(`items[${index}].dateLastSaved must be a string or null.`);
    }
    for (const field of ['inheritedParentalRatingValue', 'inheritedParentalRatingSubValue'] as const) {
      if (item[field] !== undefined && item[field] !== null && !Number.isInteger(item[field])) {
        throw new TypeError(`items[${index}].${field} must be an integer or null.`);
      }
    }
    for (const field of ['parentId', 'topParentId', 'ownerId', 'primaryVersionId'] as const) {
      // Nullable<Guid>.HasValue is true for Guid.Empty, and AlbumIds can match
      // such a direct ParentId. It intentionally has no BaseItems principal.
      if (field === 'parentId' && idKey(item[field]) === idKey(EMPTY_ID)) continue;
      if (item[field] != null) requireItemId(item[field], `items[${index}].${field}`);
    }
    if (item.ancestorIds !== undefined) {
      if (!Array.isArray(item.ancestorIds)) throw new TypeError(`items[${index}].ancestorIds must be an array.`);
      for (const [ancestorIndex, ancestorId] of item.ancestorIds.entries()) {
        requireItemId(ancestorId, `items[${index}].ancestorIds[${ancestorIndex}]`);
      }
    }
  }
  for (const item of items) {
    const path: Array<string> = [];
    const visited = new Set<string>();
    let current: FilterItem | undefined = item;
    while (current?.parentId != null) {
      const currentId = idKey(current.id);
      if (visited.has(currentId)) {
        throw new Error(`Parent cycle detected: ${[...path, current.key].join(' -> ')}.`);
      }
      visited.add(currentId);
      path.push(current.key);
      current = itemById.get(idKey(current.parentId));
    }
  }

  for (const [index, link] of (fixture.links ?? []).entries()) {
    requireItemId(link.parentId, `links[${index}].parentId`);
    requireItemId(link.childId, `links[${index}].childId`);
  }

  const people = fixture.people ?? [];
  if (!Array.isArray(people)) throw new TypeError('Fixture people must be an array.');
  const personByKey = uniqueMap(people, {
    kind: 'person key',
    key: (person, index) => requiredKey(person.key, `people[${index}].key`),
  });
  uniqueMap(people, {
    kind: 'person id',
    key: (person, index) => requiredId(person.id, `people[${index}].id`),
  });
  for (const [index, link] of (fixture.peopleLinks ?? []).entries()) {
    requireItemKey(link.itemKey, `peopleLinks[${index}].itemKey`);
    requiredKey(link.personKey, `peopleLinks[${index}].personKey`);
    if (!personByKey.has(link.personKey)) throw new Error(`Unknown peopleLinks[${index}].personKey: ${link.personKey}.`);
  }

  const itemValues = fixture.itemValues ?? [];
  const itemValueByKey = uniqueMap(itemValues, {
    kind: 'item-value key',
    key: (value, index) => requiredKey(value.key, `itemValues[${index}].key`),
  });
  uniqueMap(itemValues, {
    kind: 'item-value id',
    key: (value, index) => requiredId(value.id, `itemValues[${index}].id`),
  });
  for (const [index, value] of itemValues.entries()) {
    const type = typeof value.type === 'string' ? itemValueTypes[value.type] : value.type;
    if (!Number.isInteger(type)) throw new Error(`Unknown itemValues[${index}].type: ${value.type}.`);
  }
  for (const [index, link] of (fixture.itemValueLinks ?? []).entries()) {
    requireItemKey(link.itemKey, `itemValueLinks[${index}].itemKey`);
    requiredKey(link.valueKey, `itemValueLinks[${index}].valueKey`);
    if (!itemValueByKey.has(link.valueKey)) throw new Error(`Unknown itemValueLinks[${index}].valueKey: ${link.valueKey}.`);
  }

  const validateStreamReference = (stream: FilterStream, label: string, implicitItem: FilterItem | null) => {
    if (!stream || typeof stream !== 'object') throw new TypeError(`${label} must be an object.`);
    const byId = stream.itemId == null ? null : requireItemId(stream.itemId, `${label}.itemId`);
    const byKey = stream.itemKey == null ? null : requireItemKey(stream.itemKey, `${label}.itemKey`);
    if (!implicitItem && !byId && !byKey) throw new Error(`${label} must reference an itemId or itemKey.`);
    const expected = implicitItem ?? byId ?? byKey;
    if ((byId && idKey(byId.id) !== idKey(expected!.id)) || (byKey && idKey(byKey.id) !== idKey(expected!.id))) {
      throw new Error(`${label} has conflicting item references.`);
    }
    const streamType = stream.streamType ?? stream.type;
    if (typeof streamType === 'string' && !['Audio', 'Video', 'Subtitle'].includes(streamType)) {
      throw new Error(`Unknown ${label} stream type: ${streamType}.`);
    }
    if (typeof streamType !== 'string' && !Number.isInteger(streamType)) {
      throw new TypeError(`${label} stream type must be Audio, Video, Subtitle, or an integer.`);
    }
  };
  for (const [index, stream] of (fixture.mediaStreams ?? []).entries()) {
    validateStreamReference(stream, `mediaStreams[${index}]`, null);
  }
  for (const [itemIndex, item] of items.entries()) {
    if (item.streams !== undefined && !Array.isArray(item.streams)) {
      throw new TypeError(`items[${itemIndex}].streams must be an array.`);
    }
    for (const [streamIndex, stream] of (item.streams ?? []).entries()) {
      validateStreamReference(stream, `items[${itemIndex}].streams[${streamIndex}]`, item);
    }
  }
  for (const [index, image] of (fixture.images ?? []).entries()) {
    requireItemKey(image.itemKey, `images[${index}].itemKey`);
    requiredId(image.id, `images[${index}].id`);
    if (!Number.isInteger(image.imageType)) throw new TypeError(`images[${index}].imageType must be an integer.`);
  }

  uniqueMap(fixture.cases, {
    kind: 'case name',
    key: (testCase, index) => requiredKey(testCase.name, `cases[${index}].name`),
  });
  for (const [index, testCase] of fixture.cases.entries()) {
    if (typeof testCase.query !== 'string') throw new TypeError(`cases[${index}].query must be a string.`);
    if (!Array.isArray(testCase.scope)) throw new TypeError(`cases[${index}].scope must be an array.`);
    for (const flag of ['omitScope', 'omitParentId', 'omitIds', 'omitSortBy', 'assertOrder', 'expectRuntimeError'] as const) {
      if (testCase[flag] !== undefined && typeof testCase[flag] !== 'boolean') {
        throw new TypeError(`cases[${index}].${flag} must be a boolean.`);
      }
    }
    if (testCase.recursive !== undefined && testCase.recursive !== null && typeof testCase.recursive !== 'boolean') {
      throw new TypeError(`cases[${index}].recursive must be true, false, or null.`);
    }
    if (testCase.expectedStatus !== undefined
      && (!Number.isInteger(testCase.expectedStatus) || testCase.expectedStatus < 100 || testCase.expectedStatus > 599)) {
      throw new TypeError(`cases[${index}].expectedStatus must be an HTTP status integer.`);
    }
    if (testCase.sortBy !== undefined && typeof testCase.sortBy !== 'string') {
      throw new TypeError(`cases[${index}].sortBy must be a string.`);
    }
    if (testCase.detailExpectedStatus !== undefined
      && (!Number.isInteger(testCase.detailExpectedStatus) || testCase.detailExpectedStatus < 100 || testCase.detailExpectedStatus > 599)) {
      throw new TypeError(`cases[${index}].detailExpectedStatus must be an HTTP status integer.`);
    }
    if (testCase.parallelRequests !== undefined
      && (!Number.isInteger(testCase.parallelRequests) || testCase.parallelRequests < 2 || testCase.parallelRequests > 32)) {
      throw new TypeError(`cases[${index}].parallelRequests must be an integer from 2 through 32.`);
    }
    if (testCase.parallelQueries !== undefined
      && (!Array.isArray(testCase.parallelQueries) || testCase.parallelQueries.length < 2
        || testCase.parallelQueries.length > 32 || testCase.parallelQueries.some((query) => typeof query !== 'string'))) {
      throw new TypeError(`cases[${index}].parallelQueries must be 2 to 32 query strings.`);
    }
    if (testCase.parallelQueries && testCase.parallelRequests) {
      throw new TypeError(`cases[${index}] cannot combine parallelQueries and parallelRequests.`);
    }
    for (const [scopeIndex, itemKey] of testCase.scope.entries()) {
      requireItemKey(itemKey, `cases[${index}].scope[${scopeIndex}]`);
    }
    if (testCase.parentKey != null) requireItemKey(testCase.parentKey, `cases[${index}].parentKey`);
    if (testCase.detailKey != null) requireItemKey(testCase.detailKey, `cases[${index}].detailKey`);
    if (testCase.policy != null) {
      if (typeof testCase.policy !== 'object' || Array.isArray(testCase.policy)) {
        throw new TypeError(`cases[${index}].policy must be an object.`);
      }
      for (const name of ['AllowedTags', 'BlockedTags']) {
        if (!Array.isArray(testCase.policy[name]) || testCase.policy[name].some(tag => typeof tag !== 'string')) {
          throw new TypeError(`cases[${index}].policy.${name} must be an array of strings.`);
        }
      }
    }
    if (testCase.configuration != null && (typeof testCase.configuration !== 'object' || Array.isArray(testCase.configuration))) {
      throw new TypeError(`cases[${index}].configuration must be an object.`);
    }
    if (testCase.omitScope && testCase.parentKey != null) {
      throw new Error(`cases[${index}] cannot combine omitScope with parentKey.`);
    }
    if (testCase.omitScope && (testCase.omitParentId || testCase.omitIds || Object.hasOwn(testCase, 'recursive'))) {
      throw new Error(`cases[${index}] cannot combine omitScope with explicit scope controls.`);
    }
    if (testCase.omitParentId && testCase.parentKey != null) {
      throw new Error(`cases[${index}] cannot combine omitParentId with parentKey.`);
    }
    const endpoints = testCase.endpoints ?? ['items', 'legacy'];
    if (!Array.isArray(endpoints) || endpoints.length === 0) throw new TypeError(`cases[${index}].endpoints must be a non-empty array.`);
    for (const endpoint of endpoints) {
      if (!endpointNames.has(endpoint)) throw new Error(`Unknown cases[${index}].endpoint: ${endpoint}.`);
      if (endpoint === 'detail' && !testCase.detailKey) {
        throw new Error(`cases[${index}].detailKey is required for the detail endpoint.`);
      }
    }
    if ((testCase.parallelRequests || testCase.parallelQueries)
      && (endpoints.length !== 1 || (testCase.expectedStatus ?? 200) >= 400)) {
      throw new TypeError(`cases[${index}] parallel requests require one successful endpoint.`);
    }
    const auth = testCase.auth ?? 'user';
    if (!authenticationKinds.has(auth)) throw new Error(`Unknown cases[${index}].auth: ${auth}.`);
  }
}

function emptyRow(table: string) {
  return Object.fromEntries(tableDefinition(table).columns
    .filter(column => !column.generated)
    .map(column => [column.name, column.nullable ? null
      : column.clrType === 'bool' ? false
        : column.type === 'TEXT' ? ''
          : column.clrType === 'uint' || column.clrType === 'long' ? 0n : 0] as const));
}

function baseItemRow(item: FilterItem, rootId: string, scenarioName: string) {
  const isFolder = item.isFolder ?? ['AggregateFolder', 'CollectionFolder', 'Folder', 'BoxSet', 'MusicAlbum', 'MusicArtist', 'Playlist', 'PlaylistsFolder', 'Series', 'UserRootFolder', 'UserView'].includes(item.type);
  const isMovie = item.type === 'Movie';
  const mediaType = Object.hasOwn(item, 'mediaType')
    ? item.mediaType
    : isMovie ? 'Video' : item.type === 'Audio' ? 'Audio' : 'Unknown';
  const familyId = item.primaryVersionId ?? item.id;
  const defaultData = !isMovie ? {} : {
    VideoType: 'VideoFile',
    IsHD: (item.width ?? 0) >= 1200,
    IsShortcut: false,
    Width: item.width ?? 0,
    Height: item.height ?? 0,
    RemoteTrailers: [],
  };
  return {
    ...emptyRow('BaseItems'),
    Id: item.id,
    Type: typeNames[item.type],
    Name: item.name,
    CleanName: Object.hasOwn(item, 'cleanName') ? item.cleanName : cleanValue(item.name),
    SortName: Object.hasOwn(item, 'sortName') ? item.sortName : cleanValue(item.name),
    ParentId: item.parentId ?? null,
    TopParentId: Object.hasOwn(item, 'topParentId') ? item.topParentId : rootId,
    PrimaryVersionId: item.primaryVersionId ?? null,
    OwnerId: item.ownerId ?? null,
    ExtraType: item.extraType ?? null,
    PresentationUniqueKey: item.presentationUniqueKey ?? `${scenarioName}-${idKey(familyId)}`,
    ProductionYear: item.productionYear ?? null,
    Overview: item.overview ?? null,
    Width: item.width ?? null,
    Height: item.height ?? null,
    Genres: item.genresText ?? null,
    Studios: item.studiosText ?? null,
    Tags: item.tagsText ?? null,
    OfficialRating: item.officialRating ?? null,
    CustomRating: item.customRating ?? null,
    InheritedParentalRatingValue: item.inheritedParentalRatingValue ?? null,
    InheritedParentalRatingSubValue: item.inheritedParentalRatingSubValue ?? null,
    IsFolder: isFolder,
    IsMovie: isMovie,
    IsSeries: item.type === 'Series',
    MediaType: mediaType,
    UnratedType: isMovie ? 'Movie'
      : ['MusicAlbum', 'MusicArtist'].includes(item.type) ? 'Music' : 'Other',
    Path: Object.hasOwn(item, 'path') ? item.path : isFolder || ['Person', 'MusicArtist'].includes(item.type)
      ? `Z:\\ItemFilterHttp\\${item.key}`
      : `Z:\\ItemFilterHttp\\${item.key}.${item.type === 'Audio' ? 'flac' : 'mkv'}`,
    DateCreated: '2026-09-27 12:00:00',
    DateModified: '2026-09-27 12:00:00',
    DateLastSaved: item.dateLastSaved ?? '2026-09-27 12:00:00',
    Data: item.dataText ?? JSON.stringify(item.data ?? defaultData),
  };
}

function seedOperations(fixture: FilterFixture, scenarioName: string) {
  const itemById = new Map(fixture.items.map((item) => [idKey(item.id), item] as const));
  const itemByKey = new Map(fixture.items.map((item) => [item.key, item] as const));
  const itemValueByKey = new Map((fixture.itemValues ?? []).map((value) => [value.key, value] as const));
  const personByKey = new Map((fixture.people ?? []).map((person) => [person.key, person] as const));
  const operations: [string, Record<string, unknown>][] = [];
  for (const item of fixture.items) operations.push(['BaseItems', baseItemRow(item, fixture.rootId, scenarioName)]);
  for (const item of fixture.items) {
    const ancestors = Array.isArray(item.ancestorIds) ? [...item.ancestorIds] : [];
    if (!Array.isArray(item.ancestorIds)) {
      let parentId = item.parentId;
      while (parentId) {
        ancestors.push(parentId);
        parentId = itemById.get(idKey(parentId))?.parentId;
      }
    }
    for (const parentItemId of new Map(ancestors.map(id => [idKey(id), id] as const)).values()) {
      operations.push(['AncestorIds', { ItemId: item.id, ParentItemId: parentItemId }]);
    }
  }
  for (const link of fixture.links ?? []) operations.push(['LinkedChildren', {
    ParentId: link.parentId,
    SortOrder: link.sortOrder,
    ChildId: link.childId,
    ChildType: link.childType,
  }]);
  const fixtureStreams = [
    ...(fixture.mediaStreams ?? []),
    ...fixture.items.flatMap((item) => (item.streams ?? []).map((stream, index) => ({ ...stream, itemId: item.id, index }))),
  ];
  for (const [index, stream] of fixtureStreams.entries()) {
    const streamType = stream.streamType ?? stream.type;
    operations.push(['MediaStreamInfos', {
      ...emptyRow('MediaStreamInfos'),
      ItemId: stream.itemId ?? itemByKey.get(stream.itemKey!)?.id,
      StreamIndex: stream.index ?? index,
      StreamType: typeof streamType === 'string' ? ['Audio', 'Video', 'Subtitle'].indexOf(streamType) : streamType,
      Language: stream.language ?? null,
    }]);
  }
  for (const person of fixture.people ?? []) {
    operations.push(['Peoples', {
      Id: person.id,
      Name: person.name,
      PersonType: person.personType ?? null,
    }]);
  }
  for (const [index, link] of (fixture.peopleLinks ?? []).entries()) {
    const item = itemByKey.get(link.itemKey);
    const person = personByKey.get(link.personKey);
    operations.push(['PeopleBaseItemMap', {
      ItemId: item!.id,
      PeopleId: person!.id,
      Role: link.role ?? '',
      ListOrder: link.listOrder ?? index,
      SortOrder: link.sortOrder ?? null,
    }]);
  }
  for (const value of fixture.itemValues ?? []) {
    const type = typeof value.type === 'string' ? itemValueTypes[value.type] : value.type;
    if (!Number.isInteger(type)) throw new Error(`Unknown item-value type: ${value.type}`);
    operations.push(['ItemValues', {
      ItemValueId: value.id,
      Type: type,
      Value: value.value,
      CleanValue: Object.hasOwn(value, 'cleanValue') ? value.cleanValue : cleanValue(value.value),
    }]);
  }
  for (const link of fixture.itemValueLinks ?? []) {
    const item = itemByKey.get(link.itemKey);
    const value = itemValueByKey.get(link.valueKey);
    operations.push(['ItemValuesMap', {
      ItemValueId: value!.id,
      ItemId: item!.id,
    }]);
  }
  for (const image of fixture.images ?? []) {
    const item = itemByKey.get(image.itemKey);
    operations.push(['BaseItemImageInfos', {
      ...emptyRow('BaseItemImageInfos'),
      Id: image.id,
      ItemId: item!.id,
      ImageType: image.imageType,
      Path: image.path ?? `Z:\\ItemFilterHttp\\images\\${image.id}.jpg`,
      DateModified: image.dateModified ?? '2026-09-27 12:00:00',
      Width: image.width ?? 100,
      Height: image.height ?? 100,
      Blurhash: image.blurHash == null ? null : Buffer.from(image.blurHash),
    }]);
  }
  return operations;
}

async function seed(database: PostgresDatabase, fixture: FilterFixture, scenarioName: string) {
  const operations = seedOperations(fixture, scenarioName);
  await database.transaction(async (transaction) => {
    for (const [table, row] of operations) {
      for (const column of tableDefinition(table).columns) {
        if (column.clrType.replace('?', '') === 'Guid' && row[column.name] != null) {
          const value = row[column.name];
          assert.equal(typeof value, 'string', column.name);
          row[column.name] = (value as string).toUpperCase();
        }
      }
      if (table === 'BaseItems') assert.ok(typeof row.Id === 'string');
      if (table === 'BaseItems' && row.Type === typeNames.AggregateFolder) {
        const existing = await transaction.rows('BaseItems', { whereIn: { Id: [row.Id as string, (row.Id as string).toUpperCase()] } });
        assert.equal(existing.length, 1, 'The native seeded aggregate must reuse the actual runtime aggregate.');
        assert.equal(existing[0].Type, typeNames.AggregateFolder);
        continue;
      }
      if (table === 'BaseItems') {
        const existing = await transaction.rows('BaseItems', { where: { Id: row.Id as string } });
        if (existing.length) {
          assert.equal(existing.length, 1);
          assert.equal(existing[0].Type, row.Type);
          assert.equal(fixture.items.find((item) => idKey(item.id) === idKey(row.Id))?.existingNative, true,
            `Only a declared existing native fixture identity may replace its controlled row: ${row.Type} ${row.Id}.`);
          await transaction.upsert(table, row);
          continue;
        }
      }
      if (table === 'AncestorIds') {
        await transaction.upsert(table, row);
        continue;
      }
      await transaction.insert(table, row);
    }
  });
}

async function prepareSeededRoots(runtime: FilterRuntime, database: PostgresDatabase, programDataPath: string) {
  const host = runtime.libraryScanHost!;
  const before = await database.rows('BaseItems');
  const observations = { kind: 'complete-seeded-catalogue-before-first-root-use-and-startup',
    roots: [] as Array<{ live: ReturnType<typeof describe>; suppliedRows: typeof before; afterReadRows: typeof before; canonicalPath: { stored: unknown; actual: unknown } }>, virtualChildren: [] as Array<unknown> };
  const describe = (item: { Id: unknown; NativeType?: unknown; Path?: unknown; Name?: unknown; ParentId?: unknown; IsRoot?: unknown; PhysicalLocations?: Iterable<string | null> | null; PhysicalLocationsList?: Iterable<string | null> | null; }) => ({ Id: item.Id, NativeType: item.NativeType,
    Path: item.Path, Name: item.Name, ParentId: item.ParentId, IsRoot: item.IsRoot,
    physicalLocations: { present: item.PhysicalLocations !== undefined,
      value: item.PhysicalLocations == null ? item.PhysicalLocations : [...item.PhysicalLocations] },
    physicalLocationsList: { present: item.PhysicalLocationsList !== undefined,
      value: item.PhysicalLocationsList == null ? item.PhysicalLocationsList : [...item.PhysicalLocationsList] } });
  // Native receives the complete controlled catalogue before first manager
  // use. Seed the unstarted Node runtime first as well; close is a terminal
  // owner operation, not a fixture-only cache reset.
  const roots = [await host.getUserRootFolder(), await host.getAggregateFolder()];
  for (const root of roots) {
    const rows = await database.rows('BaseItems', { where: { Id: root.Id.toUpperCase() } });
    assert.ok(rows.length <= 1);
    if (root.Type === 'AggregateFolder') assert.equal(rows.length, 1);
    const supplied = before.filter((row) => idKey(row.Id) === idKey(root.Id));
    assert.deepEqual(rows, supplied, 'First root acquisition preserves the complete supplied persistent row or its absence.');
    assert.equal(root.NativeType, typeNames[root.Type]);
    const canonicalPath = root.Type === 'UserRootFolder'
      ? path.join(programDataPath, 'root', 'default') : path.join(programDataPath, 'root');
    assert.equal(root.Path, canonicalPath);
    observations.roots.push({ live: describe(root), suppliedRows: supplied, afterReadRows: rows,
      canonicalPath: { stored: rows[0]?.Path ?? null, actual: root.Path } });
  }
  for (const item of roots[1].VirtualChildren!) {
    const rows = await database.rows('BaseItems', { where: { Id: item.Id.toUpperCase() } });
    assert.equal(rows.length, 1);
    const supplied = before.filter((row) => idKey(row.Id) === idKey(item.Id));
    assert.deepEqual(rows, supplied, 'The initialized virtual child retains every supplied persistent field.');
    observations.virtualChildren.push({ ...describe(item), suppliedRows: supplied, afterReadRows: rows });
  }
  assert.deepEqual(await database.rows('BaseItems'), before, 'Root acquisition does not create or rewrite catalogue rows.');
  return observations;
}

async function targetSnapshot(database: PostgresDatabase) {
  // One observation reads every original table in order. Release its connection
  // before HTTP or filesystem work without adding a transaction or state cache.
  return observeCandidatePhase('snapshot.database', () => database.withConnection(async connection => ({
    ApiKeys: stableRows(await connection.rows('ApiKeys')),
    BaseItems: stableRows(await connection.rows('BaseItems')),
    AncestorIds: stableRows(await connection.rows('AncestorIds')),
    LinkedChildren: stableRows(await connection.rows('LinkedChildren')),
    MediaStreamInfos: stableRows(await connection.rows('MediaStreamInfos')),
    Peoples: stableRows(await connection.rows('Peoples')),
    PeopleBaseItemMap: stableRows(await connection.rows('PeopleBaseItemMap')),
    ItemValues: stableRows(await connection.rows('ItemValues')),
    ItemValuesMap: stableRows(await connection.rows('ItemValuesMap')),
    BaseItemImageInfos: stableRows(await connection.rows('BaseItemImageInfos')),
    BaseItemProviders: stableRows(await connection.rows('BaseItemProviders')),
    BaseItemMetadataFields: stableRows(await connection.rows('BaseItemMetadataFields')),
  })));
}

async function metadataSnapshot(root: string, hashFiles = false) {
  const entries: Array<{ path: string; type: string; sha256?: string }> = [] as { path: string; type: string; }[];
  async function visit(directory: string) {
    let children: import('node:fs').Dirent<string>[];
    try { children = await readdir(directory, { withFileTypes: true }); }
    catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return; throw error; }
    for (const child of children) {
      const target = path.join(directory, child.name);
      entries.push({ path: path.relative(root, target).replaceAll('\\', '/'), type: child.isDirectory() ? 'directory' : 'file' });
      if (hashFiles && child.isFile()) entries.at(-1)!.sha256 = createHash('sha256').update(await readFile(target)).digest('hex');
      if (child.isDirectory()) await visit(target);
    }
  }
  await visit(root);
  return entries.sort((left, right) => left.path.localeCompare(right.path, 'en'));
}

async function instanceFilesystemSnapshot(root: string, extra = {}) {
  const paths = { userViews: 'root/default', metadata: 'metadata', libraries: 'library-content', collections: 'data/collections', ...extra };
  return Object.fromEntries(await Promise.all(Object.entries(paths).map(async ([name, relative]) => {
    const directory = path.join(root, relative);
    const resolved = path.relative(path.resolve(root), path.resolve(directory));
    if (resolved === '..' || resolved.startsWith('..' + path.sep) || path.isAbsolute(resolved)) throw new Error('Snapshot escaped its private instance.');
    const exists = await stat(directory).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    return [name, { exists, entries: await metadataSnapshot(directory, Object.hasOwn(extra, name)) }];
  })));
}

async function portAvailable(port: number) {
  return await new Promise<boolean>(resolve => {
    const server = createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

function authorization(token: undefined | string) {
  return `MediaBrowser Client="ResolutionFilterCandidate", Device="Isolated", DeviceId="resolution-filter-candidate", Version="1"${token ? `, Token="${token}"` : ''}`;
}

function routeFor(endpoint: string, testCase: FilterCase, fixture: FilterFixture, userId: string, fields: string) {
  const query = bindFixtureUserQuery(testCase.query, { fixtureId: fixture.userId, actualId: userId });
  if (testCase.action === 'suggestions') return `${endpoint === 'legacy'
    ? '/Users/' + (testCase.suggestionUserId ?? userId) + '/Suggestions' : '/Items/Suggestions'}?${query}`;
  if (testCase.action === 'live-tv-recommended') return `/LiveTv/Programs/Recommended?${query}`;
  if (testCase.action === 'live-tv-programs') return `/LiveTv/Programs?${query}`;
  if (testCase.action === 'live-tv-program') return `/LiveTv/Programs/${encodeURIComponent(testCase.programId!)}?${query}`;
  if (testCase.action === 'live-tv-channels') return `/LiveTv/Channels?${query}`;
  if (testCase.action === 'live-tv-channel') return `/LiveTv/Channels/${encodeURIComponent(testCase.channelId!)}?${query}`;
  if (testCase.action === 'shows-episodes') return `/Shows/${encodeURIComponent(testCase.seriesId!)}/Episodes?${query}`;
  if (testCase.action === 'playback-info') return `/Items/${fixture.items.find((item) => item.key === testCase.detailKey)!.id}/PlaybackInfo?${query}`;
  if (testCase.action === 'intros') return `${endpoint === 'legacy' ? '/Users/' + (testCase.introUserId ?? userId) : ''}/Items/${testCase.introItemId ?? fixture.items.find((item) => item.key === testCase.detailKey)!.id}/Intros?${query}`;
  if (testCase.action === 'theme') return `/Items/${testCase.themeItemId ?? fixture.items.find((item) => item.key === testCase.detailKey)!.id}/${testCase.themeRoute}?${query}`;
  if (testCase.action === 'dto-detail') return `${endpoint === 'legacy' ? '/Users/' + userId : ''}/Items/${fixture.items.find((item) => item.key === testCase.detailKey)!.id}?${query}`;
  if (testCase.action === 'named-list' || testCase.action === 'named-detail') return `/${testCase.namedRoute}${testCase.action === 'named-detail' ? '/' + encodeURIComponent(testCase.itemName!) : ''}?${query}`;
  if (['filters', 'filters2'].includes(testCase.action!)) return `/Items/${testCase.action === 'filters' ? 'Filters' : 'Filters2'}?${query}`;
  if (testCase.action === 'studio-name') return `/Studios/${encodeURIComponent(testCase.studioName!)}?${query}`;
  const itemByKey = new Map(fixture.items.map((item) => [item.key, item] as const));
  if (endpoint === 'detail') return `/Items/${itemByKey.get(testCase.detailKey!)!.id}`;
  const common: Array<string> = [];
  const omitParentId = testCase.omitScope === true || testCase.omitParentId === true;
  const omitIds = testCase.omitScope === true || testCase.omitIds === true;
  if (!omitParentId) {
    const parentId = testCase.parentKey ? itemByKey.get(testCase.parentKey)!.id : fixture.rootId;
    common.push(`ParentId=${encodeURIComponent(parentId)}`);
  }
  const recursive = testCase.omitScope === true
    ? null
    : Object.hasOwn(testCase, 'recursive') ? testCase.recursive : true;
  if (recursive !== null) common.push(`Recursive=${recursive ? 'true' : 'false'}`);
  if (!omitIds) {
    const scopeIds = testCase.scope!.map((key) => itemByKey.get(key)!.id).join(',');
    common.push(`Ids=${encodeURIComponent(scopeIds)}`);
  }
  if (!testCase.omitSortBy) common.push(`SortBy=${encodeURIComponent(testCase.sortBy ?? 'SortName')}`);
  common.push(`Fields=${encodeURIComponent(testCase.fields ?? fields)}`, 'EnableImages=false', `EnableUserData=${testCase.enableUserData === true ? 'true' : 'false'}`, query);
  const prefix = (testCase.action === 'studios' ? '/Studios' : endpoint === 'items' ? '/Items' : `/Users/${userId}/Items`)
    + (testCase.action === 'latest' ? '/Latest' : '');
  return `${prefix}?${common.join('&')}`;
}

export function responseContract(response: FilterResponse, keyById: ReadonlyMap<string, string>, {
  assertOrder = false, captureOrder = false, captureItems = false, captureParentItems = false,
  captureStartIndex = false, captureTags = false, captureOfficialRatings = false,
  captureSortNames = false, captureErrorText = false, detail = false,
}: { assertOrder?: boolean; captureOrder?: boolean; captureItems?: boolean; captureParentItems?: boolean; captureStartIndex?: boolean; captureTags?: boolean; captureOfficialRatings?: boolean; captureSortNames?: boolean; captureErrorText?: boolean; detail?: boolean } = {}) {
  const problem = response.status >= 400
    ? captureErrorText && !(response.body && typeof response.body === 'object')
      ? null
      : projectProblemSummary(response.body && typeof response.body === 'object' ? response.body : { rawBody: response.bodyText }, response.status)
    : null;
  if (detail) return {
    status: response.status,
    contentType: response.contentType,
    key: response.body?.Id ? keyById.get(idKey(response.body.Id)) ?? `unknown:${response.body.Id}` : null,
    name: response.body?.Name ?? null,
    tags: response.body?.Tags ?? null,
    ...(captureErrorText && response.status >= 400 ? { errorText: response.bodyText } : {}),
    problem,
  };
  const items = Array.isArray(response.body) ? response.body : Array.isArray(response.body?.Items) ? response.body.Items : [];
  const orderedIds = items.map((item: { Id: unknown }) => idKey(item.Id));
  const orderedKeys = orderedIds.map((id: string, index: string | number) => keyById.get(id) ?? `unknown:${items[index].Id}`);
  return {
    status: response.status,
    contentType: response.contentType,
    totalRecordCount: response.body?.TotalRecordCount ?? null,
    ...(captureStartIndex ? { startIndex: response.body?.StartIndex ?? null } : {}),
    keys: [...orderedKeys].sort(),
    ...(assertOrder || captureOrder ? { orderedKeys } : {}),
    ...(captureOrder ? { orderedIds } : {}),
    ...(captureTags ? { tags: items.map((item: { Tags: unknown }, index: string | number) => ({ key: orderedKeys[index], values: item.Tags ?? null })) } : {}),
    ...(captureOfficialRatings ? { officialRatings: items.map((item: { OfficialRating: unknown }, index: string | number) => ({
      key: orderedKeys[index], value: item.OfficialRating ?? null,
    })) } : {}),
    ...(captureSortNames ? { sortNames: items.map((item: { SortName: unknown }, index: string | number) => ({
      key: orderedKeys[index], value: item.SortName ?? null,
    })) } : {}),
    ...(captureErrorText && response.status >= 400 ? { errorText: response.bodyText } : {}),
    ...(captureItems ? {
      items: items.map((item: { Name: unknown; Type: unknown; ProductionYear: unknown }, index: string | number) => ({
        key: orderedKeys[index],
        id: orderedIds[index],
        name: item.Name ?? null,
        type: item.Type ?? null,
        productionYear: item.ProductionYear ?? null,
      })),
    } : captureParentItems ? {
      // Some native contracts contain runtime-created library ids. Project the
      // parent back to the stable fixture key so candidate replay never freezes
      // a machine-specific CollectionFolder/physical-folder identifier.
      items: items.map((item: { Name: unknown; Type: unknown; ParentId: unknown }, index: string | number) => ({
        key: orderedKeys[index],
        name: item.Name ?? null,
        type: item.Type ?? null,
        parentKey: item.ParentId == null ? null
          : keyById.get(idKey(item.ParentId)) ?? `unknown:${item.ParentId}`,
      })),
    } : {}),
    problem,
  };
}

async function assertDatabaseClosed(database: PostgresDatabase) {
  try {
    await database.rows('BaseItems', { limit: 1 });
    return false;
  } catch (error) {
    const expected = failureProperty(error, 'message') === 'Client was closed and is not queryable';
    if (expected) return true;
    throw new Error(`Database close verification failed with an unexpected ${database.dialect} error.`, { cause: error });
  }
}

async function dropAndVerifyPostgresSchemas(connectionString: string | undefined, schema: string) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const names = [schema, `${schema}__mm`];
    const errors = [];
    for (const name of names) {
      try { await client.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(name)} CASCADE`); }
      catch (error) { errors.push(error); }
    }
    let remaining;
    try {
      remaining = await client.query('SELECT schema_name FROM information_schema.schemata WHERE schema_name = ANY($1::text[])',
        [names]);
    } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, `Failed to clean PostgreSQL schemas for ${schema}.`);
    return remaining!.rows.length === 0;
  } finally {
    await client.end();
  }
}

export async function recordItemFilterCandidate<Fixture extends FilterFixture>(options: FilterOptions<Fixture>) {
  return observeExecutionPhase('postgres.consumer', () => recordItemFilterCandidateObserved(options),
    { fixture: 'tests/library/item-filter-http-scenario.ts', ownerFixture: process.argv[1] });
}

async function recordItemFilterCandidateObserved<Fixture extends FilterFixture>({ dialect, fixture, connectionString, scenarioName, configuration = {},
  fields = 'Width,Height', captureOrder = false, captureItems = false, captureParentItems = false,
  captureStartIndex = false, captureTags = false, captureOfficialRatings = false, captureSortNames = false,
  captureErrorText = false, captureResponseBodies = false, captureCaseRuntimeErrors = false, trackUserData = false,
  trackFilesystem = false, trackSideEffectCase = null,
  prepareInstance = null, prepareScenario = null, prepareCase = null, afterEndpoint = null, captureCaseStages = false, captureEndpointStages = false,
  captureShutdownState = false, captureFilesystemDomains = false,
  extraFilesystemDomains = {}, captureStateKeys = [],
  requestTimeoutMs = 15000 }: FilterOptions<Fixture>) {
  if (!['postgres'].includes(dialect)) throw new Error(`Unknown database dialect: ${dialect}.`);
  if (!Array.isArray(captureStateKeys) || captureStateKeys.some(key => typeof key !== 'string' || !key)) throw new TypeError('State snapshot keys must be nonempty strings.');
  const snapshotState = (db: PostgresDatabase) => observeCandidatePhase('snapshot.state', async () =>
    Object.fromEntries(await Promise.all(captureStateKeys.map(async key => [key, await db.getState(key)]))));
  if (typeof fields !== 'string') throw new TypeError('fields must be a string.');
  if (typeof captureOrder !== 'boolean') throw new TypeError('captureOrder must be a boolean.');
  if (typeof captureItems !== 'boolean') throw new TypeError('captureItems must be a boolean.');
  if (typeof captureParentItems !== 'boolean') throw new TypeError('captureParentItems must be a boolean.');
  if (captureItems && captureParentItems) throw new TypeError('captureItems and captureParentItems are mutually exclusive.');
  if (typeof captureStartIndex !== 'boolean') throw new TypeError('captureStartIndex must be a boolean.');
  if (typeof captureTags !== 'boolean') throw new TypeError('captureTags must be a boolean.');
  if (typeof captureOfficialRatings !== 'boolean') throw new TypeError('captureOfficialRatings must be a boolean.');
  if (typeof captureSortNames !== 'boolean') throw new TypeError('captureSortNames must be a boolean.');
  if (typeof captureErrorText !== 'boolean') throw new TypeError('captureErrorText must be a boolean.');
  if (typeof captureResponseBodies !== 'boolean' || typeof captureCaseRuntimeErrors !== 'boolean' || typeof trackUserData !== 'boolean') {
    throw new TypeError('Response and user-data capture flags must be boolean.');
  }
  if (prepareScenario !== null && typeof prepareScenario !== 'function') throw new TypeError('prepareScenario must be a function.');
  if (prepareInstance !== null && typeof prepareInstance !== 'function') throw new TypeError('prepareInstance must be a function.');
  if (prepareCase !== null && typeof prepareCase !== 'function') throw new TypeError('prepareCase must be a function.');
  if (afterEndpoint !== null && typeof afterEndpoint !== 'function') throw new TypeError('afterEndpoint must be a function.');
  if (typeof captureEndpointStages !== 'boolean' || (captureEndpointStages && !trackFilesystem)) {
    throw new TypeError('Endpoint-stage capture requires filesystem tracking.');
  }
  if (typeof captureShutdownState !== 'boolean') throw new TypeError('Shutdown-state capture must be a boolean.');
  if (typeof captureFilesystemDomains !== 'boolean' || (captureFilesystemDomains && !trackFilesystem)) {
    throw new TypeError('Filesystem-domain capture requires filesystem tracking.');
  }
  if (typeof captureCaseStages !== 'boolean' || (captureCaseStages && !trackFilesystem)) {
    throw new TypeError('Case-stage capture requires filesystem tracking.');
  }
  if (trackSideEffectCase != null && (!trackFilesystem || typeof trackSideEffectCase !== 'string')) {
    throw new TypeError('Side-effect tracking requires a case name and filesystem tracking.');
  }
  validateFixture(fixture);
  // PostgresDatabase reserves a strict 40-character explicit-schema budget.
  // Keep the 16-character random suffix while making long scenario labels safe.
  const slug = String(scenarioName).replace(/[^a-z0-9]+/giu, '_').replace(/^_+|_+$/gu, '').toLowerCase().slice(0, 23);
  if (!slug) throw new TypeError('scenarioName must contain an ASCII letter or digit.');
  const schema = `${slug}_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const database = await observeCandidatePhase('setup.database', () => PostgresDatabase.open({ connectionString, schema, create: true }));
  const runtimeErrors: unknown[] = [];
  let runtime!: FilterRuntime;
  let port: number | undefined;
  interface ShutdownObservation {
    afterShutdown?: Awaited<ReturnType<typeof targetSnapshot>>;
    userDataAfterShutdown?: unknown[];
    stateAfterShutdown?: Record<string, unknown>;
    filesystemDomainsAfterShutdown?: Awaited<ReturnType<typeof instanceFilesystemSnapshot>>;
  }
  let result;
  let shutdownObservation: ShutdownObservation | undefined;
  let scenarioError: unknown;
  let scenarioFailed = false;
  const cleanupErrors: unknown[] = [];
  let currentCase: string | null = null;
  const requestHistory = [] as Array<{ case: string | null; method: string; route: string; completed: boolean; status?: number; }>;
  const failureFile = path.join(validationOutputRoot(), 'item-filter-failure-' + schema + '.jsonl');
  const runtimeErrorFile = path.join(validationOutputRoot(), 'item-filter-runtime-' + schema + '.jsonl');
  assertValidationOutputChild(failureFile);
  assertValidationOutputChild(runtimeErrorFile);
  const describeError = (error: unknown, seen = new Set<object>()): unknown => {
    try {
      if (typeof error === 'string') return connectionString ? error.replaceAll(connectionString, '[fixture-secret]') : error;
      if (error === null || typeof error === 'boolean') return error;
      if (typeof error === 'number') return Number.isFinite(error) ? error : { valueType: 'number', value: String(error) };
      if (typeof error !== 'object') return { valueType: typeof error,
        ...(typeof error === 'bigint' ? { value: error.toString() } : {}) };
      if (seen.has(error)) return { circular: true };
      seen.add(error);
      try {
        if (Array.isArray(error)) return Array.from(error, value => describeError(value, seen));
        const keys = new Set<string>(Object.getOwnPropertyNames(error));
        if (error instanceof Error) for (const key of ['name', 'code', 'status', 'statusCode', 'message', 'stack', 'cause', 'errors']) {
          if (key in error) keys.add(key);
        }
        return Object.fromEntries([...keys].map(key => {
          try { return [key, describeError(Reflect.get(error, key), seen)]; }
          catch { return [key, { unavailable: true }]; }
        }));
      } finally { seen.delete(error); }
    } catch { return { unavailable: true }; }
  };
  const recordRuntimeError = (error: unknown) => {
    try {
      const observation = describeError(error);
      runtimeErrors.push(observation);
      mkdirSync(path.dirname(runtimeErrorFile), { recursive: true });
      appendFileSync(runtimeErrorFile, JSON.stringify({ scenarioName, schema, caseName: currentCase,
        at: new Date().toISOString(), error: observation }) + '\n');
    } catch { /* Diagnostic collection must not change the request or background operation. */ }
  };
  const retainCleanupFailure = (error: unknown) => {
    cleanupErrors.push(error);
    if (!scenarioFailed) { scenarioFailed = true; scenarioError = error; }
  };
  const preserveFailure = async (phase: string) => {
    try {
      await mkdir(path.dirname(failureFile), { recursive: true });
      await appendFile(failureFile, JSON.stringify({ phase, scenarioName, schema, currentCase, requestHistory,
        error: describeError(scenarioError), cleanupErrors: cleanupErrors.map(error => describeError(error)), runtimeErrors,
        cleanup, scope: 'Actual failure/cause chain, runtime diagnostics and request progress only; no retry or changed expectation.' }) + '\n');
    } catch { /* Preserve the original business failure even when diagnostics cannot be written. */ }
  };
  let programDataDirectory!: string;
  const cleanup = { runtimeClosed: false, databaseClosed: false, portReleased: false,
    postgresSchemasRemoved: false } as { runtimeClosed: boolean; databaseClosed: boolean; portReleased: boolean; postgresSchemasRemoved: boolean; programDataDirectoryRemoved?: boolean };
  let databaseClosed = false;
  const saveQueryObservations = observeCandidateQueries(database, scenarioName);
  const closeDatabase = database.close.bind(database);
  database.close = async () => { await observeCandidatePhase('close.database', () => closeDatabase()); databaseClosed = true; };
  try {
    programDataDirectory = await observeCandidatePhase('setup.directory', () => mkdtemp(path.join(tmpdir(), 'mm-item-filter-')));
    if (prepareInstance) await observeCandidatePhase('setup.prepare-instance', () => prepareInstance({ programDataPath: programDataDirectory, database }));
    runtime = await observeCandidatePhase('runtime-open', () => createUnstartedTestRuntime({
      database,
      configuration: { IsStartupWizardCompleted: true, UICulture: 'en-US', ...configuration },
      serverId: `${slug}-${dialect}`,
      serverName: 'Item Filter HTTP Test',
      programDataPath: programDataDirectory,
      onError: recordRuntimeError,
    }));
    const closeFile = path.join(validationOutputRoot(), 'item-filter-close-' + schema + '.jsonl');
    assertValidationOutputChild(closeFile);
    try { await mkdir(path.dirname(closeFile), { recursive: true }); }
    catch { /* Close observation is independent of the owned runtime resources. */ }
    const recordClose = <Value extends object>(value: Value) => {
      try { appendFileSync(closeFile, JSON.stringify({ ...value, time: new Date().toISOString(),
        scope: 'Actual owner close entry and settlement only; no timeout, retry or forced release.' }) + '\n'); }
      catch { /* Owner close results do not depend on diagnostic I/O. */ }
    };
    const observedOwners = new Set<object>(runtime.networkHost.listeners.map((entry) => entry.server));
    for (const [name, owner] of [...Object.entries(runtime), ['resourceGraph', runtime.linkedChildren?.resourceGraph]]) {
      if (!owner || typeof owner !== 'object' || !('close' in owner) || typeof owner.close !== 'function' || observedOwners.has(owner)) continue;
      observedOwners.add(owner);
      const close = owner.close;
      owner.close = function (...args: unknown[]) {
        recordClose({ owner: name, phase: 'start' });
        try {
          return Promise.resolve(close.apply(this, args)).then(value => {
            recordClose({ owner: name, phase: 'settled' }); return value;
          }, error => { recordClose({ owner: name, phase: 'failed', error: describeError(error) }); throw error; });
        } catch (error) { recordClose({ owner: name, phase: 'failed', error: describeError(error) }); throw error; }
      };
    }
    if (captureEndpointStages || captureShutdownState) {
      const closeStore = runtime.store.close.bind(runtime.store);
      runtime.store.close = async () => {
        // Capture shutdown after HTTP and all background hosts have stopped,
        // immediately before closing the native connection.
        const snapshot = shutdownObservation;
        if (snapshot) await runtime.store.run(async connection => {
          snapshot.afterShutdown = await targetSnapshot(connection);
          if (trackUserData) snapshot.userDataAfterShutdown = stableRows(await connection.rows('UserData'));
          if (captureStateKeys.length) snapshot.stateAfterShutdown = await snapshotState(connection);
        });
        return closeStore();
      };
    }
    const user = await observeCandidatePhase('setup.user', async () => {
      const created = await runtime.users.createUser({ Name: 'FilterAdmin', Password: 'filter password' });
      const current = requireFixture(await runtime.users.getUser(created.Id), 'persisted test user');
      await runtime.users.updatePolicy(created.Id, { ...current.Policy, IsAdministrator: true, EnableAllFolders: true });
      return requireFixture(await runtime.users.getUser(created.Id), 'filter administrator');
    });
    await observeCandidatePhase('setup.seed', () => seed(database, fixture, slug));
    if (prepareScenario) await observeCandidatePhase('setup.prepare-scenario', () => prepareScenario({ database, programDataPath: programDataDirectory, fixture, user, users: runtime.users,
      storage: runtime.storage, plugins: runtime.plugins }));
    const rootPreparation = await observeCandidatePhase('setup.roots', () => prepareSeededRoots(runtime, database, programDataDirectory));
    await observeCandidatePhase('runtime-start', () => runtime.start());
    port = runtime.networkHost.listeners.find((entry) => entry.scheme === 'http' && entry.bound)!.port;
    const origin = `http://127.0.0.1:${port}`;
    const request = async (route: string | URL, { method = 'GET', token, body }: { method?: string; token?: string; body?: unknown } = {}) => {
      const description = new URL(route, origin);
      for (const key of description.searchParams.keys()) if (/^(?:api_key|access_token|accesstoken|token)$/iu.test(key))
        description.searchParams.set(key, '[fixture-secret]');
      const observed: { case: string | null; method: string; route: string; completed: boolean; status?: number } = { case: currentCase, method, route: description.pathname + description.search, completed: false };
      requestHistory.push(observed);
      const response = await observeCandidatePhase('request.headers', () => fetch(origin + route, {
        method,
        signal: AbortSignal.timeout(requestTimeoutMs),
        headers: {
          Accept: 'application/json',
          Authorization: authorization(token),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }));
      const bodyText = await observeCandidatePhase('request.body', () => response.text());
      observed.completed = true; observed.status = response.status;
      let parsed;
      try { parsed = bodyText === '' ? null : JSON.parse(bodyText); }
      catch { parsed = undefined; }
      return {
        status: response.status,
        contentType: response.headers.get('content-type'),
        bodyText,
        ...(parsed === undefined ? {} : { body: parsed }),
      };
    };

    const login = await request('/Users/AuthenticateByName', {
      method: 'POST',
      body: { Username: 'FilterAdmin', Pw: 'filter password' },
    });
    if (login.status !== 200) throw new Error(`Candidate login failed with ${login.status}.`);
    const userToken = login.body.AccessToken;
    const appName = `${scenarioName} HTTP Oracle`;
    const createKey = await request(`/Auth/Keys?app=${encodeURIComponent(appName)}`, { method: 'POST', token: userToken });
    if (createKey.status !== 200) throw new Error(`Candidate API-key creation failed with ${createKey.status}.`);
    const listedKeys = await request('/Auth/Keys', { token: userToken });
    if (listedKeys.status !== 200) throw new Error(`Candidate API-key listing failed with ${listedKeys.status}.`);
    const apiKey = listedKeys.body.Items.find((item: { AppName: string }) => item.AppName === appName)?.AccessToken;
    if (!apiKey) throw new Error('Candidate API key was not returned by /Auth/Keys.');

    let caseServerConfiguration;
    if (fixture.cases.some((testCase) => testCase.serverConfiguration)) {
      const current = await request('/System/Configuration', { token: apiKey });
      assert.equal(current.status, 200, current.bodyText);
      caseServerConfiguration = current.body;
    }

    let warmUserViews = null;
    if (fixture.warmUserViews) {
      for (const [field, suffix] of [['configuration', 'Configuration'], ['policy', 'Policy']] as const) {
        const updated = await request('/Users/' + user.Id + '/' + suffix, { method: 'POST', token: apiKey,
          body: { ...login.body.User[suffix], ...fixture.warmUserViews[field] } });
        assert.equal(updated.status, 204, updated.bodyText);
      }
      const route = '/UserViews?UserId=' + user.Id + '&IncludeHidden=true';
      const response = await request(route, { token: userToken });
      assert.equal(response.status, 200, response.bodyText);
      assert.ok(Array.isArray(response.body?.Items));
      await runtime.library.userViews.drain();
      warmUserViews = { route, response, refreshQueueDrained: true };
    }
    const beforeReads = await targetSnapshot(database);
    const stateBeforeReads = captureStateKeys.length ? await snapshotState(database) : null;
    const userDataBeforeReads = trackUserData ? stableRows(await database.rows('UserData')) : null;
    const filesystemBeforeReads = trackFilesystem
      ? await metadataSnapshot(path.join(programDataDirectory, 'metadata')) : null;
    const filesystemDomainsBeforeReads = captureFilesystemDomains ? await instanceFilesystemSnapshot(programDataDirectory, extraFilesystemDomains) : null;
    const keyById = new Map(fixture.items.map((item) => [idKey(item.id), item.key] as const));
    const cases = [];
    type CaseSnapshot = {
      database: Awaited<ReturnType<typeof targetSnapshot>>;
      filesystem: Awaited<ReturnType<typeof metadataSnapshot>>;
      userData?: import('../../src/sessions/user-data-contracts.js').UserDataRow[];
      filesystemDomains?: Awaited<ReturnType<typeof instanceFilesystemSnapshot>>;
    };
    const caseStages: Array<{
      name: string;
      endpoint?: string;
      before?: CaseSnapshot | null;
      after?: CaseSnapshot;
      database?: CaseSnapshot['database'];
      filesystem?: CaseSnapshot['filesystem'];
    }> = [];
    const sideEffect = trackSideEffectCase == null ? null : {} as {
      before?: Awaited<ReturnType<typeof targetSnapshot>>;
      filesystemBefore?: Awaited<ReturnType<typeof metadataSnapshot>>;
      afterRepeat?: unknown;
      afterFirst?: unknown;
      filesystemAfterRepeat?: unknown;
      filesystemAfterFirst?: Array<{ path: string; type: string; sha256?: string; }>;
      [key: string]: unknown;
    };
    let httpCases = 0;
    for (const testCase of fixture.cases) {
      currentCase = testCase.name;
      const endpoints = testCase.endpoints ?? ['items', 'legacy'];
      if (prepareCase) await observeCandidatePhase('case.prepare', () => prepareCase({ testCase, runtime, database, user }));
      let policyReadback;
      let serverConfigurationReadback;
      if (testCase.serverConfiguration) {
        const update = await request('/System/Configuration', { method: 'POST', token: apiKey,
          body: { ...caseServerConfiguration, ...testCase.serverConfiguration } });
        assert.equal(update.status, 204, testCase.name + ': ' + update.bodyText);
        const effective = await request('/System/Configuration', { token: apiKey });
        assert.equal(effective.status, 200, testCase.name + ': ' + effective.bodyText);
        for (const [field, value] of Object.entries(testCase.serverConfiguration)) {
          assert.deepEqual(effective.body[field], value, testCase.name + ': ' + field);
        }
        serverConfigurationReadback = effective.body;
      }
      if (testCase.configuration) {
        const update = await request(`/Users/${user.Id}/Configuration`, { method: 'POST', token: apiKey,
          body: { ...user.Configuration, ...testCase.configuration } });
        if (update.status !== 204) throw new Error(`${testCase.name}: candidate user configuration update returned ${update.status}: ${update.bodyText}`);
      }
      if (testCase.policy) {
        const update = await request(`/Users/${user.Id}/Policy`, { method: 'POST', token: apiKey,
          body: { ...user.Policy, ...testCase.policy } });
        if (update.status !== 204) throw new Error(`${testCase.name}: candidate policy update returned ${update.status}: ${update.bodyText}`);
        if (typeof testCase.policy.IsAdministrator === 'boolean') {
          const effective = await request(`/Users/${user.Id}`, { token: userToken });
          if (effective.status !== 200 || effective.body.Policy.IsAdministrator !== testCase.policy.IsAdministrator) {
            throw new Error(`${testCase.name}: candidate administrator policy readback did not match.`);
          }
          policyReadback = effective.body.Policy;
        }
      }
      if ((testCase.parallelRequests || testCase.parallelQueries) && testCase.name === trackSideEffectCase) {
        throw new TypeError('Parallel requests cannot capture intermediate side-effect stages.');
      }
      const endpointContracts = [];
      if (testCase.name === trackSideEffectCase) {
        sideEffect!.before = await targetSnapshot(database);
        sideEffect!.filesystemBefore = await metadataSnapshot(path.join(programDataDirectory, 'metadata'));
      }
      for (const endpoint of endpoints) {
        const before = captureEndpointStages ? await observeCandidatePhase('snapshot.before-endpoint', async () => ({ database: await targetSnapshot(database),
          filesystem: await metadataSnapshot(path.join(programDataDirectory, 'metadata')),
          ...(trackUserData ? { userData: stableRows(await database.rows('UserData')) } : {}),
          ...(captureFilesystemDomains ? { filesystemDomains: await instanceFilesystemSnapshot(programDataDirectory, extraFilesystemDomains) } : {}) })) : null;
        const token = testCase.auth === 'apiKey' ? apiKey : userToken;
        const runtimeErrorStart = runtimeErrors.length;
        const routes = testCase.parallelQueries
          ? testCase.parallelQueries.map((query) => routeFor(endpoint, { ...testCase, query }, fixture, user.Id, fields))
          : Array.from({ length: testCase.parallelRequests ?? 1 },
            () => routeFor(endpoint, testCase, fixture, user.Id, fields));
        const requestDescription = { method: testCase.method ?? 'GET', ...(Object.hasOwn(testCase, 'body')
          ? { body: bindFixtureRequestBody(testCase, { user: { fixtureId: fixture.userId, actualId: user.Id } }) } : {}) };
        const responses = await Promise.all(routes.map((route) => request(route, { token, ...requestDescription })));
        if (afterEndpoint) await observeCandidatePhase('endpoint.after', () => afterEndpoint({ testCase, endpoint, responses, runtime, database, user }));
        for (const response of responses) {
          if (endpoint === 'detail' && testCase.detailExpectedStatus !== undefined
            && response.status !== testCase.detailExpectedStatus) {
            throw new Error(`${testCase.name}:detail returned ${response.status}, expected ${testCase.detailExpectedStatus}.`);
          }
          endpointContracts.push({
            endpoint,
            ...(testCase.action?.startsWith('live-tv-program') || testCase.action?.startsWith('live-tv-channel') || testCase.action === 'shows-episodes'
              ? { request: requestDescription } : {}),
            ...(captureResponseBodies ? { response } : {}),
            ...(captureCaseRuntimeErrors ? { runtimeErrors: runtimeErrors.slice(runtimeErrorStart) } : {}),
            contract: responseContract(response, keyById, {
              assertOrder: testCase.assertOrder === true,
              captureOrder,
              captureItems,
              captureParentItems,
              captureStartIndex,
              captureTags,
              captureOfficialRatings,
              captureSortNames: captureSortNames && (testCase.fields ?? fields).split(',').includes('SortName'),
              captureErrorText,
              detail: endpoint === 'detail',
            }),
          });
          if (testCase.name === trackSideEffectCase) {
            const stage = endpointContracts.length === 1 ? 'afterFirst' : 'afterRepeat';
            sideEffect![stage] = await targetSnapshot(database);
            sideEffect![`filesystem${stage[0].toUpperCase()}${stage.slice(1)}`]
              = await metadataSnapshot(path.join(programDataDirectory, 'metadata'));
          }
          httpCases++;
        }
        if (captureEndpointStages) caseStages.push({ name: testCase.name, endpoint, before,
          after: await observeCandidatePhase('snapshot.after-endpoint', async () => ({ database: await targetSnapshot(database),
            filesystem: await metadataSnapshot(path.join(programDataDirectory, 'metadata')),
            ...(trackUserData ? { userData: stableRows(await database.rows('UserData')) } : {}),
            ...(captureFilesystemDomains ? { filesystemDomains: await instanceFilesystemSnapshot(programDataDirectory, extraFilesystemDomains) } : {}) })) });
      }
      cases.push({ name: testCase.name, query: testCase.query, scope: testCase.scope,
        ...(policyReadback ? { policyReadback } : {}),
        ...(serverConfigurationReadback ? { serverConfigurationReadback } : {}),
        ...(testCase.policy ? { policy: testCase.policy } : {}),
        ...(testCase.configuration ? { configuration: testCase.configuration } : {}),
        ...(testCase.serverConfiguration ? { serverConfiguration: testCase.serverConfiguration } : {}),
        ...(testCase.detailKey ? { detailKey: testCase.detailKey } : {}),
        ...(testCase.parentKey ? { parentKey: testCase.parentKey } : {}),
        ...(testCase.omitScope ? { omitScope: true } : {}),
        ...(testCase.omitParentId ? { omitParentId: true } : {}),
        ...(testCase.omitIds ? { omitIds: true } : {}),
        ...(Object.hasOwn(testCase, 'recursive') ? { recursive: testCase.recursive } : {}),
        ...(testCase.omitSortBy ? { omitSortBy: true } : {}),
        ...(testCase.assertOrder ? { assertOrder: true } : {}),
        ...(testCase.parallelRequests ? { parallelRequests: testCase.parallelRequests } : {}),
        ...(testCase.parallelQueries ? { parallelQueries: testCase.parallelQueries } : {}),
        ...(Object.hasOwn(testCase, 'expectedStatus') ? { expectedStatus: testCase.expectedStatus } : {}),
        ...(Object.hasOwn(testCase, 'detailExpectedStatus') ? { detailExpectedStatus: testCase.detailExpectedStatus } : {}),
        auth: testCase.auth ?? 'user', endpoints: endpointContracts });
      if (captureCaseStages) caseStages.push({ name: testCase.name,
        database: await targetSnapshot(database),
        filesystem: await metadataSnapshot(path.join(programDataDirectory, 'metadata')) });
    }
    const afterReads = await targetSnapshot(database);
    const stateAfterReads = captureStateKeys.length ? await snapshotState(database) : null;
    const userDataAfterReads = trackUserData ? stableRows(await database.rows('UserData')) : null;
    const filesystemAfterReads = trackFilesystem
      ? await metadataSnapshot(path.join(programDataDirectory, 'metadata')) : null;
    const filesystemDomainsAfterReads = captureFilesystemDomains ? await instanceFilesystemSnapshot(programDataDirectory, extraFilesystemDomains) : null;
    if (sideEffect && !sideEffect.afterFirst) throw new Error(`Side-effect case not run: ${trackSideEffectCase}.`);
    const captured = { dialect, schema: dialect === 'postgres' ? schema : null, programDataDirectory, userId: user.Id,
      serverId: `${slug}-${dialect}`, rootPreparation, cases, httpCases,
      beforeReads, afterReads, filesystemBeforeReads, filesystemAfterReads,
      filesystemAfterShutdown: undefined as Awaited<ReturnType<typeof metadataSnapshot>> | undefined,
      ...(captureStateKeys.length ? { stateBeforeReads, stateAfterReads } : {}),
      ...(warmUserViews ? { warmUserViews } : {}),
      ...(trackUserData ? { userDataBeforeReads, userDataAfterReads } : {}),
      ...(captureFilesystemDomains ? { filesystemDomainsBeforeReads, filesystemDomainsAfterReads } : {}),
      sideEffect, caseStages, runtimeErrors, cleanup };
    result = captured as typeof captured & ShutdownObservation;
    shutdownObservation = result;
  } catch (error) {
    scenarioFailed = true; scenarioError = error;
    await preserveFailure('operation-failed');
  } finally {
    try {
      if (runtime) await observeCandidatePhase('close.runtime', () => runtime.close());
      else if (!databaseClosed) await database.close();
      cleanup.runtimeClosed = runtime ? runtime.networkHost.listeners.every((entry) => !entry.server.listening) : true;
    } catch (error) {
      retainCleanupFailure(error);
    }
    try { cleanup.databaseClosed = await observeCandidatePhase('close.verify-database', () => assertDatabaseClosed(database)); }
    catch (error) { retainCleanupFailure(error); }
    if (port !== undefined) {
      try { cleanup.portReleased = await observeCandidatePhase('close.verify-port', () => portAvailable(port!)); }
      catch (error) { retainCleanupFailure(error); }
    }
    if (dialect === 'postgres') {
      try { cleanup.postgresSchemasRemoved = await observeCandidatePhase('close.postgres-schema', () => dropAndVerifyPostgresSchemas(connectionString, schema)); }
      catch (error) { retainCleanupFailure(error); }
    }
    if (programDataDirectory) {
      try {
        result && (result.filesystemAfterShutdown = await metadataSnapshot(path.join(programDataDirectory, 'metadata')));
        if (result && captureFilesystemDomains) result.filesystemDomainsAfterShutdown = await instanceFilesystemSnapshot(programDataDirectory, extraFilesystemDomains);
        const parent = path.resolve(tmpdir());
        const target = path.resolve(programDataDirectory);
        if (!target.startsWith(parent + path.sep) || !path.basename(target).startsWith('mm-item-filter-')) {
          throw new Error('The isolated item-filter directory escaped the system temporary directory.');
        }
        await observeCandidatePhase('close.program-data', () => rm(target, { recursive: true, force: false }));
        cleanup.programDataDirectoryRemoved = await stat(target).then(() => false, error => error.code === 'ENOENT');
      } catch (error) { retainCleanupFailure(error); }
    }
  }
  await saveQueryObservations();
  if (scenarioFailed) { await preserveFailure('cleanup-finished'); throw scenarioError; }
  assert.ok(result, 'A completed item-filter scenario must retain its HTTP and database observations.');
  return result;
}

export function recordResolutionFilterCandidate<Fixture extends FilterFixture>(options: Omit<FilterOptions<Fixture>, 'scenarioName'>) {
  return recordItemFilterCandidate({ ...options, scenarioName: 'resolution-filter' });
}
