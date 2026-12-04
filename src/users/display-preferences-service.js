import { md5Guid, lowerInvariant } from '../core/identity.js';
import { domainError, nativeGuid, enumName } from './native.js';
import { tryParseClrInt32Enum } from '../metadata/clr-enum.js';
import { clrTrim, clrWhitespace } from '../metadata/whitespace.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextBytes } from '../database/native-text.js';

export const displayPreferenceEnums = Object.freeze({
  ScrollDirection: ['Horizontal', 'Vertical'], SortOrder: ['Ascending', 'Descending'],
  IndexingKind: ['PremiereDate', 'ProductionYear', 'CommunityRating'], ChromecastVersion: ['Stable', 'Unstable'],
  HomeSectionType: ['None', 'SmallLibraryTiles', 'LibraryButtons', 'ActiveRecordings', 'Resume', 'ResumeAudio', 'LatestMedia', 'NextUp', 'LiveTv', 'ResumeBook'],
  ViewType: ['Albums', 'AlbumArtists', 'Artists', 'Channels', 'Collections', 'Episodes', 'Favorites', 'Genres', 'Guide', 'Movies', 'Networks',
    'Playlists', 'Programs', 'Recordings', 'Schedule', 'Series', 'Shows', 'Songs', 'Suggestions', 'Trailers', 'Upcoming', 'Authors', 'Books',
    'Folders', 'Mixed', 'Photos', 'PhotoAlbums', 'SeriesTimers', 'Studios', 'Videos']
});
const sectionDefaults = [1, 4, 5, 9, 8, 7, 6, 0];
const maxPreferenceEntries = 10000;
const preferenceBatchSize = 128;
const booleanWhitespace = new RegExp(`^[${clrWhitespace}\\u0000]+|[${clrWhitespace}\\u0000]+$`, 'gu');
const parseEnum = (value, type) => tryParseClrInt32Enum(value, displayPreferenceEnums[type], { ignoreCase: true });
const enumNumber = (value, type) => typeof value === 'number' ? value : displayPreferenceEnums[type].indexOf(value);
const enumText = (value, type) => String(enumName(value, displayPreferenceEnums[type]));
const present = value => value != null && value !== '';

function parseInteger(value) {
  const text = value.replace(/\0+$/u, '');
  if (!/^[\x09-\x0d\x20]*[+-]?[0-9]+[\x09-\x0d\x20]*$/u.test(text)) throw new TypeError('Invalid display preference integer.');
  const number = Number(text);
  if (number < -2147483648 || number > 2147483647) throw new RangeError('Display preference integer is out of range.');
  return number === 0 ? 0 : number;
}

function itemIdentity(value) {
  try { return nativeGuid(value); } catch { return nativeGuid(md5Guid(value)); }
}

// Emby's flat dictionary has no DisplayPreferencesDto defaults or enum coercion.
// A separate client scope keeps its arbitrary keys and nullable strings intact
// in the native exchange tables, including settings unknown to Jellyfin.
function userSettingsIdentity(userId) {
  return { UserId: nativeGuid(userId), ItemId: itemIdentity('usersettings'), Client: 'emby-usersettings' };
}

async function requireSettingsUser(database, userId) {
  if (!(await database.rows('Users', { where: { Id: userId }, columns: ['Id'], limit: 1 })).length) {
    throw domainError(404, 'User not found');
  }
}

async function* pages(database, table, where) {
  let after;
  while (true) {
    const rows = await database.rows(table, { where, limit: 128, ...(after && { after }) });
    for (const row of rows) yield row;
    if (rows.length < 128) return;
    after = { Id: rows.at(-1).Id };
  }
}

async function writeUserSettingsBatch(database, where, rows, partial) {
  if (!partial) return database.insertBatch('CustomItemDisplayPreferences', rows);
  const table = `${q(database.schemaName)}."CustomItemDisplayPreferences"`;
  // Preserve the row identity and sequence value of an existing setting.
  // Only previously unseen keys reach the INSERT in each bounded batch.
  await database.client.query(`WITH incoming AS (
      SELECT * FROM unnest($4::bytea[], $5::bytea[]) WITH ORDINALITY AS entry("Key", "Value", "Order")
    ), updated AS (
      UPDATE ${table} stored SET "Value" = incoming."Value"
      FROM incoming WHERE stored."UserId" = $1 AND stored."ItemId" = $2 AND stored."Client" = $3
        AND stored."Key" = incoming."Key"
      RETURNING stored."Key"
    )
    INSERT INTO ${table} ("UserId", "ItemId", "Client", "Key", "Value")
    SELECT $1, $2, $3, incoming."Key", incoming."Value" FROM incoming
    WHERE NOT EXISTS (SELECT 1 FROM updated WHERE updated."Key" = incoming."Key")
    ORDER BY incoming."Order"`, [nativeTextBytes(where.UserId), nativeTextBytes(where.ItemId), nativeTextBytes(where.Client),
    rows.map(row => nativeTextBytes(row.Key)), rows.map(row => row.Value == null ? null : nativeTextBytes(row.Value))]);
}

export class DisplayPreferencesService {
  #pending = new Set();
  #closed = false;
  #closing;

  constructor({ store, onError = () => {} } = {}) {
    if (!store) throw new TypeError('Display preferences require a PostgreSQL store.');
    Object.assign(this, { store, onError });
  }

  #run(operation) {
    if (this.#closed) return Promise.reject(domainError(503, 'Display preferences are closed.'));
    const pending = this.store.run(operation);
    this.#pending.add(pending);
    void pending.then(() => this.#pending.delete(pending), () => this.#pending.delete(pending));
    return pending;
  }

  async #display(where, find) {
    const current = await find();
    if (current) return current;
    try {
      return await this.store.transaction(database => database.insert('DisplayPreferences', {
        ...where, ShowSidebar: false, ShowBackdrop: true, ScrollDirection: 0, IndexBy: null,
        SkipForwardLength: 30000, SkipBackwardLength: 10000, ChromecastVersion: 0,
        EnableNextVideoInfoOverlay: false, DashboardTheme: null, TvHome: null
      }));
    } catch (error) {
      if (error?.code === '23505' && error.constraint === 'IX_DisplayPreferences_UserId_ItemId_Client') {
        // The failed transaction has rolled back. Read the winner in a fresh snapshot.
        const stored = await find();
        if (stored) return stored;
      }
      throw error;
    }
  }

  async #item(database, where) {
    const find = async connection => (await connection.rows('ItemDisplayPreferences', { where, limit: 1 }))[0];
    const current = await find(database);
    if (current) return current;
    // ItemDisplayPreferences has no unique scope index. Recheck under the store's writer lock.
    return this.store.transaction(async database => {
      const stored = await find(database);
      if (stored) return stored;
      return database.insert('ItemDisplayPreferences', {
        ...where, ViewType: 0, RememberIndexing: false, IndexBy: null,
        RememberSorting: false, SortBy: 'SortName', SortOrder: 0
      });
    });
  }

  get(displayPreferencesId, userId, client) {
    const where = { UserId: nativeGuid(userId), ItemId: itemIdentity(displayPreferencesId), Client: client };
    return this.#run(async database => {
      const custom = new Map();
      const display = await this.#display(where, () => database.transaction(async database => {
        const current = (await database.rows('DisplayPreferences', { where, limit: 1 }))[0];
        if (current) for await (const section of pages(database, 'HomeSection', { DisplayPreferencesId: current.Id })) {
          custom.set('homesection' + section.Order, lowerInvariant(enumText(section.Type, 'HomeSectionType')));
        }
        return current;
      }, { readOnly: true, isolation: 'repeatable-read' }));
      const item = await this.#item(database, where);
      custom.set('chromecastVersion', lowerInvariant(enumText(display.ChromecastVersion, 'ChromecastVersion')));
      custom.set('skipForwardLength', String(display.SkipForwardLength));
      custom.set('skipBackLength', String(display.SkipBackwardLength));
      custom.set('enableNextVideoInfoOverlay', display.EnableNextVideoInfoOverlay ? 'True' : 'False');
      custom.set('tvhome', display.TvHome); custom.set('dashboardTheme', display.DashboardTheme);
      await database.transaction(async database => {
        for await (const entry of pages(database, 'CustomItemDisplayPreferences', where)) {
          if (!custom.has(entry.Key)) custom.set(entry.Key, entry.Value);
        }
      }, { readOnly: true, isolation: 'repeatable-read' });
      return { Id: display.ItemId.toLowerCase(), SortBy: item.SortBy,
        IndexBy: display.IndexBy == null ? null : enumText(display.IndexBy, 'IndexingKind'),
        RememberIndexing: item.RememberIndexing, PrimaryImageHeight: 250, PrimaryImageWidth: 250,
        CustomPrefs: custom, ScrollDirection: enumName(display.ScrollDirection, displayPreferenceEnums.ScrollDirection),
        ShowBackdrop: display.ShowBackdrop, RememberSorting: item.RememberSorting,
        SortOrder: enumName(item.SortOrder, displayPreferenceEnums.SortOrder), ShowSidebar: display.ShowSidebar, Client: display.Client };
    });
  }

  getUserSettings(userId) {
    const where = userSettingsIdentity(userId);
    return this.#run(database => database.transaction(async database => {
      await requireSettingsUser(database, where.UserId);
      const settings = new Map();
      for await (const entry of pages(database, 'CustomItemDisplayPreferences', where)) settings.set(entry.Key, entry.Value);
      return settings;
    }, { readOnly: true, isolation: 'repeatable-read' }));
  }

  updateUserSettings(userId, settings, { partial = false } = {}) {
    const where = userSettingsIdentity(userId);
    if (settings.size > maxPreferenceEntries) return Promise.reject(domainError(400, 'Too many user settings.'));
    return this.#run(() => this.store.transaction(async database => {
      await requireSettingsUser(database, where.UserId);
      if (!partial) await database.deleteWhere('CustomItemDisplayPreferences', where);
      let batch = [];
      for (const [Key, Value] of settings) {
        batch.push({ ...where, Key, Value });
        if (batch.length === preferenceBatchSize) {
          await writeUserSettingsBatch(database, where, batch, partial);
          batch = [];
        }
      }
      if (batch.length) await writeUserSettingsBatch(database, where, batch, partial);
    }));
  }

  update(displayPreferencesId, userId, client, input) {
    const where = { UserId: nativeGuid(userId), ItemId: itemIdentity(displayPreferencesId), Client: client };
    return this.#run(async database => {
      const display = await this.#display(where, async () => (await database.rows('DisplayPreferences', { where, limit: 1 }))[0]);
      display.IndexBy = parseEnum(input.IndexBy, 'IndexingKind');
      if (display.IndexBy != null) display.IndexBy = enumNumber(display.IndexBy, 'IndexingKind');
      display.ShowBackdrop = input.ShowBackdrop; display.ShowSidebar = input.ShowSidebar;
      display.ScrollDirection = enumNumber(input.ScrollDirection, 'ScrollDirection');
      const custom = new Map(input.CustomPrefs);
      const chromecast = custom.get('chromecastVersion');
      const parsed = present(chromecast) ? parseEnum(chromecast, 'ChromecastVersion') : 'Stable';
      if (parsed == null) {
        const numeric = clrTrim(chromecast).replace(/\0+$/u, '');
        if (/^[+-]?\d+$/u.test(numeric) && (Number(numeric) < -2147483648 || Number(numeric) > 2147483647)) {
          throw new RangeError('Chromecast version is out of range.');
        }
        throw domainError(400, 'Invalid Chromecast version.');
      }
      display.ChromecastVersion = enumNumber(parsed, 'ChromecastVersion'); custom.delete('chromecastVersion');
      const overlay = custom.get('enableNextVideoInfoOverlay');
      const boolean = present(overlay) ? overlay.replace(booleanWhitespace, '') : 'true';
      if (!ordinalIgnoreCaseEquals(boolean, 'true') && !ordinalIgnoreCaseEquals(boolean, 'false')) throw new TypeError('Invalid next video overlay preference.');
      display.EnableNextVideoInfoOverlay = ordinalIgnoreCaseEquals(boolean, 'true'); custom.delete('enableNextVideoInfoOverlay');
      for (const [key, field] of [['skipBackLength', 'SkipBackwardLength'], ['skipForwardLength', 'SkipForwardLength']]) {
        display[field] = present(custom.get(key)) ? parseInteger(custom.get(key)) : 15000; custom.delete(key);
      }
      display.DashboardTheme = custom.has('dashboardTheme') ? custom.get('dashboardTheme') : ''; custom.delete('dashboardTheme');
      display.TvHome = custom.has('tvhome') ? custom.get('tvhome') : ''; custom.delete('tvhome');
      const sections = [];
      for (const [key, value] of custom) {
        if (!ordinalIgnoreCaseEquals(key.slice(0, 'homesection'.length), 'homesection')) continue;
        const order = parseInteger(key.slice('homesection'.length));
        let type = parseEnum(value, 'HomeSectionType');
        if (type == null) {
          if (order < 0) throw new RangeError('Home section order is out of range.');
          type = order < 8 ? sectionDefaults[order] : 0;
        } else type = enumNumber(type, 'HomeSectionType');
        custom.delete(key); sections.push({ DisplayPreferencesId: display.Id, Order: order, Type: type });
      }
      for (const [key, value] of custom) {
        if (!ordinalIgnoreCaseEquals(key.slice(0, 'landing-'.length), 'landing-')) continue;
        if (!present(value)) custom.delete(key);
        else if (parseEnum(value, 'ViewType') == null) {
          this.onError(new Error(`Invalid ViewType: ${value}`)); custom.delete(key);
        }
      }
      if (custom.size + sections.length > maxPreferenceEntries) throw domainError(400, 'Too many custom display preferences.');
      const item = await this.#item(database, where);
      Object.assign(item, { SortBy: input.SortBy ?? 'SortName', SortOrder: enumNumber(input.SortOrder, 'SortOrder'),
        RememberIndexing: input.RememberIndexing, RememberSorting: input.RememberSorting, ItemId: where.ItemId });
      await this.store.transaction(async database => {
        await database.deleteWhere('CustomItemDisplayPreferences', where);
        const customRows = [...custom].map(([Key, Value]) => ({ ...where, Key, Value }));
        if (customRows.length) {
          if (typeof database.insertBatch === 'function') {
            for (let offset = 0; offset < customRows.length; offset += 500) {
              await database.insertBatch('CustomItemDisplayPreferences', customRows.slice(offset, offset + 500));
            }
          } else {
            for (const row of customRows) await database.insert('CustomItemDisplayPreferences', row);
          }
        }
      });
      await this.store.transaction(database => database.update('ItemDisplayPreferences', { Id: item.Id }, item));
      await this.store.transaction(async database => {
        await database.update('DisplayPreferences', { Id: display.Id }, display);
        // Detached native HomeSections are appended; previous rows remain persisted.
        for (let offset = 0; offset < sections.length; offset += preferenceBatchSize) {
          await database.insertBatch('HomeSection', sections.slice(offset, offset + preferenceBatchSize));
        }
      });
    });
  }

  close() {
    this.#closed = true;
    return this.#closing ??= Promise.allSettled([...this.#pending]).then(() => {});
  }
}
