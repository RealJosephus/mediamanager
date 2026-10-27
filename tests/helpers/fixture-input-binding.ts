// Input identities belong to fixture roles, not to arbitrary matching strings.
// This deliberately does not use the candidate HTTP/model binder as an oracle.
interface IdentityBinding { fixtureId: string; actualId: string }
interface Bindings { user: IdentityBinding; items?: readonly IdentityBinding[] }
type Bound<Value> = Value extends string ? string :
  Value extends object ? { [Key in keyof Value]: Bound<Value[Key]> } : Value;
type FixtureRecord = Record<string, unknown>;
interface CaseInput extends FixtureRecord {
  action?: string;
  namedRoute?: string;
  method?: string;
  body?: unknown;
  query?: string;
  parallelQueries?: string[];
}
interface ItemInput extends FixtureRecord {
  type: string;
  data?: unknown;
  ancestorIds?: unknown[];
  streams?: unknown[];
}
interface FixtureInput {
  userId: string;
  rootId: string;
  items: ItemInput[];
  cases: CaseInput[];
  links?: unknown[];
  mediaStreams?: unknown[];
  warmUserViews?: unknown;
}
interface QueryRole { identity: (value: string) => string; list?: boolean }

const guid = /^(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/iu;
const guidKey = (value: unknown) => typeof value === 'string' && guid.test(value)
  ? value.replaceAll('-', '').toLowerCase() : null;
const object = (value: unknown): value is FixtureRecord => value !== null && typeof value === 'object' && !Array.isArray(value);

function identities(bindings: readonly IdentityBinding[]) {
  const values = new Map<string | null, string>();
  for (const { fixtureId, actualId } of bindings) {
    const key = guidKey(fixtureId);
    if (!key || !guidKey(actualId)) throw new TypeError('Fixture identity bindings require complete Guid values.');
    if (values.has(key) && values.get(key) !== actualId) throw new TypeError('Conflicting fixture identity binding.');
    values.set(key, actualId);
  }
  function bind(value: string): string;
  function bind(value: unknown): unknown;
  function bind(value: unknown) { return values.get(guidKey(value)) ?? value; }
  return bind;
}

function decode(value: string) {
  try { return decodeURIComponent(value.replaceAll('+', ' ')); }
  catch { return null; }
}

function rawQuery(query: string, fields: ReadonlyMap<string, QueryRole>) {
  if (typeof query !== 'string') return query;
  return query.split('&').map(pair => {
    const equals = pair.indexOf('=');
    if (equals === -1) return pair;
    const key = decode(pair.slice(0, equals));
    const role = key === null ? undefined : fields.get(key.toLowerCase());
    if (!role) return pair;
    const replace = (token: string) => {
      const value = decode(token);
      if (value === null) return token;
      const bound = role.identity(value);
      return bound === value ? token : encodeURIComponent(bound);
    };
    const value = pair.slice(equals + 1);
    // Keep the raw delimiters, escapes, empty values, duplicate parameters and
    // every non-identity token. An invalid Guid is still the original input.
    const bound = role.list ? value.split(/(,|%2c)/iu).map((token, index) => index % 2 ? token : replace(token)).join('')
      : replace(value);
    return pair.slice(0, equals + 1) + bound;
  }).join('&');
}

export function bindFixtureUserQuery(query: string, user: IdentityBinding) {
  return rawQuery(query, new Map([['userid', { identity: identities([user]) }]]));
}

function fields(source: FixtureRecord, names: readonly string[], identity: ReturnType<typeof identities>): FixtureRecord;
function fields(source: unknown, names: readonly string[], identity: ReturnType<typeof identities>): unknown;
function fields(source: unknown, names: readonly string[], identity: ReturnType<typeof identities>) {
  if (!object(source)) return source;
  return Object.fromEntries(Object.entries(source).map(([key, value]) => [key,
    names.includes(key) ? identity(value) : value]));
}

function arrays(source: FixtureRecord, names: readonly string[], identity: ReturnType<typeof identities>): FixtureRecord;
function arrays(source: unknown, names: readonly string[], identity: ReturnType<typeof identities>): unknown;
function arrays(source: unknown, names: readonly string[], identity: ReturnType<typeof identities>) {
  if (!object(source)) return source;
  return Object.fromEntries(Object.entries(source).map(([key, value]) => [key,
    names.includes(key) && Array.isArray(value) ? value.map(identity) : value]));
}

function programsBody(testCase: Pick<CaseInput, 'action' | 'method' | 'body'>, user: ReturnType<typeof identities>, item: ReturnType<typeof identities>) {
  const body = testCase.body;
  if (testCase.action !== 'live-tv-programs' || testCase.method !== 'POST' || !object(body)) return body;
  // GetProgramsDto root roles only. Unknown properties and all nested content
  // remain literal; even a property name containing the Guid is untouched.
  return Object.fromEntries(Object.entries(body).map(([key, value]) => {
    if (key.toLowerCase() === 'userid') return [key, user(value)];
    if (key.toLowerCase() === 'libraryseriesid') return [key, item(value)];
    if (['channelids', 'genreids'].includes(key.toLowerCase())) {
      if (Array.isArray(value)) return [key, value.map(item)];
      // The designated DTO also admits a comma-delimited string collection.
      if (typeof value === 'string') return [key, value.split(',').map(item).join(',')];
    }
    return [key, value];
  }));
}

export function bindFixtureRequestBody(testCase: Pick<CaseInput, 'action' | 'method' | 'body'>, { user, items = [] }: Bindings) {
  return programsBody(testCase, identities([user]), identities(items));
}

const itemFields = ['id', 'parentId', 'topParentId', 'ownerId', 'primaryVersionId', 'seriesId', 'seasonId', 'channelId'];
const configurationArrays = ['GroupedFolders', 'OrderedViews', 'LatestItemsExcludes', 'MyMediaExcludes'];
const policyArrays = ['EnabledFolders', 'BlockedMediaFolders', 'EnableContentDeletionFromFolders', 'EnabledChannels', 'BlockedChannels'];
const videoTypes = new Set(['Video', 'Movie', 'Episode', 'MusicVideo']);

function itemData(source: unknown, type: string, user: ReturnType<typeof identities>, item: ReturnType<typeof identities>) {
  if (!object(source)) return source;
  let data = source;
  if (type === 'CollectionFolder') data = arrays(data, ['PhysicalFolderIds'], item);
  if (type === 'UserView') data = fields(fields(data, ['UserId'], user), ['DisplayParentId'], item);
  if (type === 'BoxSet') data = arrays(data, ['LibraryFolderIds'], item);
  if (type === 'Playlist') {
    data = fields(data, ['OwnerUserId'], user);
    if (Array.isArray(data.Shares)) data = { ...data, Shares: data.Shares.map((value) => fields(value, ['UserId'], user)) };
  }
  if (videoTypes.has(type) && Array.isArray(data.LinkedAlternateVersions)) {
    // Only the declared Guid relationship is rebound. Legacy string members
    // (LibraryItemId and Path) have no required binding in these inputs.
    data = { ...data, LinkedAlternateVersions: data.LinkedAlternateVersions
      .map((value) => fields(value, ['ItemId'], item)) };
  }
  return data;
}

function caseQuery(query: string, testCase: CaseInput, user: ReturnType<typeof identities>, item: ReturnType<typeof identities>) {
  const { action } = testCase;
  const roles = new Map<string, QueryRole>([['userid', { identity: user }]]);
  const add = (names: string[], list = false) => {
    for (const name of names) roles.set(name, { identity: item, list });
  };
  if (['filters', 'filters2', 'latest', 'studios'].includes(action ?? '')) add(['parentid']);
  if (action === 'named-list' && ['Artists', 'Artists/AlbumArtists', 'Genres', 'MusicGenres', 'Studios'].includes(testCase.namedRoute!)) add(['parentid']);
  if (action === undefined) {
    add(['parentid', 'adjacentto']);
    add(['ids', 'excludeitemids', 'artistids', 'albumartistids', 'genreids', 'studioids'], true);
  }
  if (action === 'live-tv-programs') {
    add(['libraryseriesid']);
    add(['channelids', 'genreids'], true);
  }
  if (action === 'shows-episodes') add(['seasonid', 'adjacentto']);
  return rawQuery(query, roles);
}

/** Bind Native preparation inputs without rewriting opaque fixture content. */
export function bindFixtureInput<T extends FixtureInput>(fixture: T, bindings: Required<Bindings>): Bound<T>;
export function bindFixtureInput(fixture: FixtureInput, { user: userBinding, items }: Required<Bindings>): unknown {
  const user = identities([userBinding]), item = identities(items);
  const preferences = (source: unknown) => !object(source) ? source : { ...source,
    ...(Object.hasOwn(source, 'configuration') ? { configuration: arrays(source.configuration!, configurationArrays, item) } : {}),
    ...(Object.hasOwn(source, 'policy') ? { policy: arrays(source.policy!, policyArrays, item) } : {}),
  };
  const testCase = (source: CaseInput) => {
    let result = preferences(source) as FixtureRecord;
    const userFields = source.action === 'suggestions' ? ['suggestionUserId'] : source.action === 'intros' ? ['introUserId'] : [];
    const fieldsByAction: Readonly<Record<string, string[]>> = { intros: ['introItemId'], theme: ['themeItemId'], 'live-tv-program': ['programId'],
      'live-tv-channel': ['channelId'], 'shows-episodes': ['seriesId'] };
    const itemFields = fieldsByAction[source.action ?? ''] ?? [];
    result = fields(fields(result, userFields, user), itemFields, item);
    if (Object.hasOwn(source, 'query')) result = { ...result, query: caseQuery(source.query!, source, user, item) };
    if (Array.isArray(source.parallelQueries)) result = { ...result,
      parallelQueries: source.parallelQueries.map((query) => caseQuery(query, source, user, item)) };
    if (Object.hasOwn(source, 'body')) result = { ...result, body: programsBody(source, user, item) };
    return result;
  };
  return { ...fixture, userId: user(fixture.userId), rootId: item(fixture.rootId),
    items: fixture.items.map((source) => ({ ...fields(source, itemFields, item),
      ...(Array.isArray(source.ancestorIds) ? { ancestorIds: source.ancestorIds.map(item) } : {}),
      ...(Array.isArray(source.streams) ? { streams: source.streams.map((stream) => fields(stream, ['itemId'], item)) } : {}),
      ...(Object.hasOwn(source, 'data') ? { data: itemData(source.data, source.type, user, item) } : {}),
    })),
    ...(Array.isArray(fixture.links) ? { links: fixture.links.map((link) => fields(link, ['parentId', 'childId'], item)) } : {}),
    ...(Array.isArray(fixture.mediaStreams) ? { mediaStreams: fixture.mediaStreams.map((stream) => fields(stream, ['itemId'], item)) } : {}),
    ...(Object.hasOwn(fixture, 'warmUserViews') ? { warmUserViews: preferences(fixture.warmUserViews) } : {}),
    cases: fixture.cases.map(testCase),
  };
}
