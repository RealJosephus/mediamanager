import { randomUUID } from 'node:crypto';
import { md5Guid } from '../core/identity.js';
import { nativeTextBytes } from '../database/native-text.js';
import { quoteIdentifier as q } from '../database/model.js';
import { domainError, nativeGuid } from './native.js';
import { failureProperty } from '../core/operation-failure.js';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { CustomDisplayPreferenceRow, UserDatabase, UserSnapshot } from './user-contracts.js';

export type HomeSection = Record<string, unknown>;

interface HomeSectionOwners {
  store: PostgresStore<UserDatabase>;
  users: { loadUser(database: UserDatabase, userId: string): Promise<UserSnapshot | null> };
}

interface HomeSectionParent {
  Id: string;
  Name?: string | null;
  CollectionType?: string | number | null;
}

interface HomeSectionInput extends HomeSection {
  Id?: string | null;
  SectionType?: string | null;
  Monitor?: readonly (string | null)[] | null;
  Query?: HomeSection | null;
}

export const homeSectionClient = 'emby-home-sections';
export const homeSectionItemId = nativeGuid(md5Guid('homescreen'));
const layoutKey = 'layout';
const queryDefaults = () => ({ StudioIds: [], TagIds: [], GenreIds: [], CollectionTypes: [] });
const sectionDefaults = () => ({ Monitor: [], ItemTypes: [], ExcludedFolders: [], CardSizeOffset: 0,
  IncludeNextUpInResume: true, Query: queryDefaults() });
const names: Readonly<Record<string, string>> = { userviews: 'My Media', resume: 'Continue Watching', resumeaudio: 'Continue Listening',
  onnow: 'On Now', latestmediablock: 'Latest Media', nextup: 'Next Up', collections: 'Collections', playlists: 'Playlists' };

function defaultLayout(user: UserSnapshot): HomeSection[] {
  return [
    { Id: 'smalllibrarytiles', SectionType: 'userviews', CardSizeOffset: -1 },
    { Id: 'resume', SectionType: 'resume', Monitor: ['videoplayback', 'markplayed'] },
    { Id: 'resumeaudio', SectionType: 'resumeaudio', Monitor: ['audioplayback', 'markplayed'] },
    { Id: 'onnow', SectionType: 'onnow', CollectionType: 'livetv', PremiumFeature: 'livetv',
      PremiumMessage: 'Emby Live TV & DVR require an active Emby Premiere subscription.', RefreshInterval: 300000 },
    { Id: 'latestmediablock', SectionType: 'latestmediablock', Query: { ...queryDefaults(),
      ...(user.Configuration.HidePlayedInLatest ? { IsPlayed: false } : {}) } },
  ].map(section => ({ ...sectionDefaults(), ...section }));
}

const identity = (userId: unknown) => ({ UserId: nativeGuid(userId), ItemId: homeSectionItemId, Client: homeSectionClient, Key: layoutKey });

function storedSections(value: string | null): unknown[] | string {
  const parsed: unknown = JSON.parse(String(value));
  if (Array.isArray(parsed) || typeof parsed === 'string') return parsed;
  if (parsed != null && !failureProperty(parsed, 'length')) return [];
  throw new TypeError('Invalid home section layout.');
}

function readSection(value: unknown): HomeSection {
  if (value == null) throw new TypeError('Invalid home section.');
  return Object(value);
}

async function readLayout(database: UserDatabase, user: UserSnapshot) {
  const row = (await database.rows('CustomItemDisplayPreferences', { where: identity(user.Id), columns: ['Id', 'Value'], limit: 1 }))[0];
  return { row, sections: row ? storedSections(row.Value) : defaultLayout(user) };
}
async function writeLayout(
  database: UserDatabase, user: UserSnapshot, sections: readonly unknown[], row: Pick<CustomDisplayPreferenceRow, 'Id'> | undefined
) {
  const Value = JSON.stringify(sections);
  if (row) await database.update('CustomItemDisplayPreferences', { Id: row.Id }, { Value });
  else await database.insert('CustomItemDisplayPreferences', { ...identity(user.Id), Value });
}
function publicSection(value: unknown): HomeSection {
  const section = readSection(value);
  const types = section.ItemTypes;
  let CollectionType = section.CollectionType;
  if (CollectionType == null && failureProperty(types, 'length')) {
    if (!Array.isArray(types)) throw new TypeError('section.ItemTypes.every is not a function');
    if (types.every(type => type === 'Audio' || type === 'MusicAlbum' || type === 'MusicArtist')) CollectionType = 'music';
  }
  const name = typeof section.SectionType === 'string' ? names[section.SectionType] : undefined;
  return { ...section, Name: section.CustomName || name || section.Name,
    ...(CollectionType ? { CollectionType } : {}) };
}
async function requireUser(users: HomeSectionOwners['users'], database: UserDatabase, userId: unknown) {
  const user = await users.loadUser(database, nativeGuid(userId));
  if (!user) throw domainError(500, 'Object reference not set to an instance of an object.');
  return user;
}

export async function readHomeLayout({ store, users, library }: HomeSectionOwners & {
  library: { getViews(query: object, options: { user: UserSnapshot }): Promise<{ Items: readonly HomeSectionParent[] }> };
}, userId: unknown, { isEditMode = false, displayMode }: { isEditMode?: boolean; displayMode?: string | null } = {}) {
  const { user, sections } = await store.run(async database => {
    const user = await requireUser(users, database, userId), { sections } = await readLayout(database, user);
    return { user, sections: sections.length ? sections : defaultLayout(user) };
  }, { readOnly: true });
  const result: HomeSection[] = [];
  let views: readonly HomeSectionParent[] | undefined;
  for (const original of sections) {
    const section = publicSection(original);
    const sectionMode = section.DisplayMode;
    if (!isEditMode && displayMode && sectionMode) {
      if (typeof sectionMode !== 'string') throw new TypeError('section.DisplayMode.split is not a function');
      if (!displayMode.split(',').some(mode => sectionMode.split(',').includes(mode))) continue;
    }
    if (isEditMode || section.SectionType !== 'latestmediablock') { result.push(section); continue; }
    views ??= (await library.getViews({}, { user })).Items;
    const excludedFolders = section.ExcludedFolders ?? [];
    if (!Array.isArray(excludedFolders) && typeof excludedFolders !== 'string') throw new TypeError('section.ExcludedFolders is not iterable');
    const excluded = new Set<unknown>([...excludedFolders, ...user.Configuration.LatestItemsExcludes]);
    for (const parent of views) {
      if (excluded.has(parent.Id) || excluded.has(parent.Id.replaceAll('-', ''))) continue;
      result.push({ ...section, Name: section.CustomName || `Latest ${parent.Name}`, Id: 'latestmedia_' + parent.Id,
        SectionType: 'latestmedia', CollectionType: parent.CollectionType, Monitor: ['markplayed'], ParentId: parent.Id, ParentItem: parent });
    }
  }
  return { user, sections: result };
}

export async function getHomeSections(...args: Parameters<typeof readHomeLayout>) {
  return (await readHomeLayout(...args)).sections;
}

export async function saveHomeSection({ store, users }: HomeSectionOwners, userId: unknown, input: HomeSectionInput) {
  return store.transaction(async database => {
    const user = await requireUser(users, database, userId), state = await readLayout(database, user);
    const sections = state.sections.length ? state.sections : defaultLayout(user);
    const id = input.Id || randomUUID().replaceAll('-', '');
    if (typeof sections === 'string') throw new TypeError('sections.findIndex is not a function');
    const index = sections.findIndex(section => ordinalIgnoreCaseEquals(readSection(section).Id, id));
    if (input.Id && index < 0) throw domainError(404, "Exception of type 'MediaBrowser.Common.Extensions.ResourceNotFoundException' was thrown.");
    const section: HomeSection = { ...sectionDefaults(), ...input, Id: id,
      Query: { ...queryDefaults(), ...input.Query },
      Monitor: input.Monitor ?? (input.SectionType === 'resume' ? ['videoplayback', 'markplayed']
        : input.SectionType === 'resumeaudio' ? ['audioplayback', 'markplayed'] : []),
    };
    // UserId is request context in the original in-memory DTO, not layout
    // state. Keeping identities on the scoped row also makes copies portable.
    delete section.UserId;
    delete section.Name;
    if (index < 0) sections.push(section); else sections[index] = section;
    await writeLayout(database, user, sections, state.row);
    return id;
  });
}

export async function changeHomeSections({ store, users }: HomeSectionOwners, userId: unknown, action: string,
  input: { Ids?: unknown; NewIndex?: unknown } | null | undefined
) {
  const ids = input?.Ids;
  if (!Array.isArray(ids)) throw domainError(400, "Value cannot be null. (Parameter 'source')");
  return store.transaction(async database => {
    const user = await requireUser(users, database, userId), state = await readLayout(database, user);
    const sections = state.sections.length ? state.sections : defaultLayout(user);
    if (typeof sections === 'string') throw new TypeError('sections.filter is not a function');
    const key = (id: unknown) => typeof id === 'string' ? ordinalIgnoreCaseKey(id) : id;
    const selected = new Set(ids.map(key));
    const matches = (section: unknown) => selected.has(key(readSection(section).Id));
    const remaining = sections.filter(section => !matches(section));
    if (action === 'Move') {
      const targetIndex = Number(input?.NewIndex);
      if (targetIndex < 0 || targetIndex >= sections.length || remaining.length === sections.length) return;
      const first = sections.findIndex(matches);
      // The target is the final leading row when moving up, and the final
      // trailing row when moving down. Emby counts the supplied IDs for the
      // offset but retains matching sections once each in their original order.
      const position = targetIndex > first ? targetIndex - ids.length + 1 : targetIndex;
      if (position < 0 || position > remaining.length) {
        throw domainError(400, "Index was out of range. Must be non-negative and less than or equal to the size of the collection. (Parameter 'index')");
      }
      remaining.splice(position, 0, ...sections.filter(matches));
    }
    await writeLayout(database, user, remaining, state.row);
  });
}

export async function copyHomeSections(
  database: Pick<UserDatabase, 'client' | 'schemaName' | 'deleteWhere'>, sourceId: unknown, targetId: unknown
) {
  const source = identity(sourceId), target = identity(targetId);
  await database.deleteWhere('CustomItemDisplayPreferences', target);
  await database.client.query(`INSERT INTO ${q(database.schemaName)}."CustomItemDisplayPreferences" ("UserId", "ItemId", "Client", "Key", "Value")
    SELECT $2::bytea, "ItemId", "Client", "Key", "Value" FROM ${q(database.schemaName)}."CustomItemDisplayPreferences"
    WHERE "UserId" = $1::bytea AND "ItemId" = $3::bytea AND "Client" = $4::bytea AND "Key" = $5::bytea`,
  [nativeTextBytes(source.UserId), nativeTextBytes(target.UserId), nativeTextBytes(source.ItemId), nativeTextBytes(homeSectionClient), nativeTextBytes(layoutKey)]);
}
