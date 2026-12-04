import { quoteIdentifier as q, tableDefinition } from '../database/model.js';
import { decodeValue } from '../database/values.js';
import { nativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { lowerInvariant, md5Guid } from '../core/identity.js';
import { nativeGuid, wireGuid } from '../users/native.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { defaultLibraryOptions } from './options.js';
import { dateTicks, idKey, libraryError, nonemptyId } from './records.js';
import { loadPostgresRowsByIds } from './postgres-library-query.js';

export const mediaSegmentTypes = Object.freeze(['Unknown', 'Commercial', 'Preview', 'Recap', 'Outro', 'Intro']);
const columns = tableDefinition('MediaSegments').columns;
export const mediaSegmentProviderId = name => md5Guid(lowerInvariant(name));
export const embyMarkerProviderName = 'Emby Chapter Markers';
export const introSkipperProviderName = 'Intro Skipper';
export const analysisProviderName = 'MediaManager Intro and Credits';

// Native Web reads MediaSourceInfo.HasSegments before requesting the segments.
// Use the same authoritative plugin rows for this flag and for the playback API.
export async function readProjectedSegmentFlags(db, ids) {
  const control = q(db.controlSchema), native = q(db.schemaName), sql = nativeTextSql(db.schemaName);
  const { rows } = await db.client.query(`SELECT item, (
    EXISTS(SELECT 1 FROM ${native}."MediaSegments" s WHERE ${sql.guidKey('s."ItemId"')}=${sql.guidKey('item')} AND (${sql.guidKey('s."SegmentProviderId"')}<>${sql.guidKey('$2::bytea')} OR s."Type" NOT IN (1,2,3,4,5)))
    OR EXISTS(SELECT 1 FROM ${control}.intro_skipper_segments p WHERE ${sql.guidKey('p.item_id')}=${sql.guidKey('item')})
    ) AS present FROM unnest($1::bytea[]) AS requested(item)`, [
    ids.map(id => nativeTextBytes(nativeGuid(id))), nativeTextBytes(mediaSegmentProviderId(introSkipperProviderName)),
  ]);
  return rows.map(row => [idKey(row.item.toString('utf8')), row.present]);
}

function readAndCloseFailure(primary, cleanup) {
  const failure = new AggregateError([primary, cleanup], 'Media segment read and cursor cleanup failed.', { cause: primary });
  if (primary !== null && ['object', 'function'].includes(typeof primary)) for (const key of ['code', 'status', 'statusCode']) {
    // Preserve public error metadata without allowing a hostile getter or
    // proxy to replace the actual read rejection or cleanup order.
    try { if (key in primary) failure[key] = primary[key]; } catch { }
  }
  return failure;
}

function segmentDto(raw) {
  const row = Object.fromEntries(columns.map(column => [column.name, decodeValue(column, raw[column.name], 'postgres')]));
  return { Id: wireGuid(row.Id), ItemId: wireGuid(row.ItemId), Type: mediaSegmentTypes[row.Type] ?? row.Type,
    StartTicks: row.StartTicks, EndTicks: row.EndTicks };
}

// Provider identities only filter existing rows. This read service never invokes
// analysis, extraction, Supports, or a provider's generation/cleanup methods.
export class MediaSegmentService {
  constructor({ store, library, providers = () => [], skipperProjection = false }) { Object.assign(this, { store, library, providers, skipperProjection }); }

  async disabledProviderNames(item) {
    const folders = item.Type === 'CollectionFolder' ? [item] : await this.library.getCollectionFolders(item);
    const folder = folders.find(value => value.Type === 'CollectionFolder');
    const options = this.library.options.libraryOptions;
    const libraryOptions = (options instanceof Map ? options.get(idKey(folder?.Id)) ?? options.get(folder?.Id)
      : options?.[folder?.Id] ?? options?.[idKey(folder?.Id)]) ?? defaultLibraryOptions();
    return (libraryOptions.DisabledMediaSegmentProviders ?? []).filter(name => name != null);
  }

  async disabledProviders(item) {
    return (await this.disabledProviderNames(item)).map(ordinalIgnoreCaseKey);
  }

  async providerEnabled(itemId, name) {
    return this.library.withItemRecord(itemId, {}, async item => !(await this.disabledProviders(item)).includes(ordinalIgnoreCaseKey(name)));
  }

  async hasPublishedProvider(name) {
    return this.store.run(async db => {
      const { rows } = await db.client.query(`SELECT 1 FROM ${q(db.schemaName)}."MediaSegments"
        WHERE ${nativeTextSql(db.schemaName).guidKey('"SegmentProviderId"')}=$1 LIMIT 1`, [idKey(mediaSegmentProviderId(name))]);
      return rows.length > 0;
    });
  }

  async heldTypes(itemId, signal, connection, precomputedDisabled) {
    const normalizedId = nativeGuid(itemId);
    const disabledNames = precomputedDisabled ?? await this.library.withItemRecord(normalizedId, {}, item => this.disabledProviderNames(item));
    const disabledKeys = new Set(disabledNames.map(ordinalIgnoreCaseKey));
    const disabledProviderIds = new Set(disabledNames.map(name => idKey(mediaSegmentProviderId(name))));
    for (const provider of this.providers()) {
      if (disabledKeys.has(ordinalIgnoreCaseKey(provider.name))) disabledProviderIds.add(idKey(mediaSegmentProviderId(provider.name)));
    }
    const read = async db => {
      const sql = nativeTextSql(db.schemaName), key = idKey(normalizedId);
      const { rows } = await db.client.query(`SELECT "Type", ${sql.guidKey('"SegmentProviderId"')} AS provider
        FROM ${q(db.schemaName)}."MediaSegments" WHERE ${sql.guidKey('"ItemId"')}=$1`, [key]);
      const held = new Set();
      for (const row of rows) {
        if (disabledProviderIds.has(row.provider)) continue;
        held.add(row.Type);
      }
      const skipperDisabled = disabledKeys.has(ordinalIgnoreCaseKey(introSkipperProviderName));
      const table = q(db.controlSchema) + '."intro_skipper_protected"';
      if (this.skipperProjection && !skipperDisabled) {
        for (const { type } of (await db.client.query(`SELECT type FROM ${table} WHERE ${sql.guidKey('item_id')}=$1`, [key])).rows) held.add(type);
      }
      return held;
    };
    return connection ? read(connection) : this.store.run(read, { signal });
  }

  async saveMissing(item, provider, candidates, signal) {
    const normalizedId = nativeGuid(item.Id);
    const disabledNames = await this.library.withItemRecord(normalizedId, {}, record => this.disabledProviderNames(record));
    if (disabledNames.map(ordinalIgnoreCaseKey).includes(ordinalIgnoreCaseKey(provider))) return;
    const expand = this.library.options.expandPath ?? (value => value);
    return this.store.run(db => db.transaction(async tx => {
      const rows = await loadPostgresRowsByIds(tx, [normalizedId], { signal });
      const current = rows.find(row => row.Id === normalizedId) ?? rows[0];
      if (!current || expand(current.Path) !== expand(item.Path) || current.RunTimeTicks !== item.RunTimeTicks
        || dateTicks(current.DateModified) !== dateTicks(item.DateModified)) return;
      const held = await this.heldTypes(normalizedId, signal, tx, disabledNames);
      for (const { Id, Type, StartTicks, EndTicks } of candidates) {
        if (held.has(Type) || StartTicks < 0n || EndTicks <= StartTicks || EndTicks > current.RunTimeTicks) continue;
        await tx.insert('MediaSegments', { Id, Type, StartTicks, EndTicks, ItemId: current.Id, SegmentProviderId: mediaSegmentProviderId(provider) });
        held.add(Type);
      }
    }, { writeLockTables: ['MediaSegments'], signal }), { signal });
  }

  read(itemId, { user = null, includeSegmentTypes = null, signal, consume }) {
    if (typeof consume !== 'function') throw new TypeError('Media segment reads require a bounded consumer.');
    if (!nonemptyId(itemId)) throw libraryError(400, "Guid can't be empty. (Parameter 'id')");
    return this.store.run(async database => {
      const selected = await this.library.withItemRecord(itemId, { user }, async item => {
        const disabled = await this.disabledProviders(item);
        const providerIds = this.providers().filter(provider => {
          return !disabled.includes(ordinalIgnoreCaseKey(provider.name));
        })
          .map(provider => mediaSegmentProviderId(provider.name));
        return { itemId: item.Id, providerIds };
      });
      if (!selected.providerIds.length || includeSegmentTypes?.length === 0) {
        return await consume({ TotalRecordCount: 0, StartIndex: 0 }, (async function* () {})());
      }
      const values = [idKey(selected.itemId), selected.providerIds.map(idKey)];
      const sql = nativeTextSql(database.schemaName);
      const typeFilter = includeSegmentTypes === null ? '' : ' AND segment."Type" = ANY($3::integer[])';
      if (includeSegmentTypes !== null) values.push(includeSegmentTypes);
      // The cursor freezes the full SQL selection/count while Node retains at
      // most one 128-row page. SQLite's equal-start rowid order survives exchange.
      let cursorCleanup, cursorCleanupFailed = false;
      try { return await database.transaction(async () => {
        const usePrivate = this.skipperProjection && selected.providerIds.includes(mediaSegmentProviderId(introSkipperProviderName));
        if (usePrivate) {
          values.push(idKey(mediaSegmentProviderId(introSkipperProviderName)));
          const skipper = '$' + values.length;
          const ctl = q(database.controlSchema);
          await database.client.query(`DECLARE media_segment_entries NO SCROLL CURSOR FOR
            SELECT segment.*,count(*) OVER () AS "__count" FROM (
              SELECT ${columns.map(c => 's.' + q(c.name)).join(',')},o.position FROM ${q(database.schemaName)}."MediaSegments" s
              JOIN ${ctl}.media_segment_order o ON o.segment_id=s."Id"
              WHERE ${sql.guidKey('s."ItemId"')}=$1 AND ${sql.guidKey('s."SegmentProviderId"')}=ANY($2::text[])
                AND (${sql.guidKey('s."SegmentProviderId"')}<>${skipper} OR s."Type" NOT IN (1,2,3,4,5))
              UNION ALL SELECT ${columns.map(c => ({ Id:'p.id',ItemId:'p.item_id',Type:'p.type',StartTicks:'p.start_ticks',EndTicks:'p.end_ticks',SegmentProviderId:sql.fromProjection(`${skipper}::text`) }[c.name])).join(',')},
                coalesce(o.position, p.position+4611686018427387904) FROM ${ctl}.intro_skipper_segments p
                LEFT JOIN ${ctl}.media_segment_order o ON o.segment_id=p.id WHERE ${sql.guidKey('p.item_id')}=$1
            ) segment WHERE true${typeFilter} ORDER BY segment."StartTicks",segment.position,segment."Id"`, values);
        } else await database.client.query(`DECLARE media_segment_entries NO SCROLL CURSOR FOR
          SELECT ${columns.map(column => `segment.${q(column.name)}`).join(', ')}, count(*) OVER () AS "__count"
          FROM ${q(database.schemaName)}."MediaSegments" segment
          JOIN ${q(database.controlSchema)}."media_segment_order" sequence ON sequence.segment_id = segment."Id"
          WHERE ${sql.guidKey('segment."ItemId"')} = $1 AND ${sql.guidKey('segment."SegmentProviderId"')} = ANY($2::text[])${typeFilter}
          ORDER BY segment."StartTicks", sequence.position`, values);
        let failed = false, primary;
        try {
          const fetch = async () => {
            signal?.throwIfAborted();
            const rows = (await database.client.query('FETCH FORWARD 128 FROM media_segment_entries')).rows;
            signal?.throwIfAborted(); return rows;
          };
          let first = await fetch();
          const count = Number(first[0]?.__count ?? 0);
          async function* pages() {
            let rows = first; first = null;
            while (rows.length) { yield rows.map(segmentDto); rows = await fetch(); }
          }
          return await consume({ TotalRecordCount: count, StartIndex: 0 }, pages());
        } catch (error) { failed = true; primary = error; throw error; }
        finally {
          try { await database.client.query('CLOSE media_segment_entries'); }
          catch (error) {
            cursorCleanupFailed = true; cursorCleanup = error;
            if (failed) throw readAndCloseFailure(primary, error);
            throw error;
          }
        }
      }, { readOnly: true, signal }); }
      finally {
        // Let transaction() finish its real ROLLBACK before marking the facade
        // unusable. An early discard would itself manufacture a rollback error
        // and replace the original consumer/close error's public metadata.
        if (cursorCleanupFailed) database.discardConnection(cursorCleanup);
      }
    }, { signal });
  }
}
