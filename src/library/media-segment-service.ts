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
import { failureProperty } from '../core/operation-failure.js';
import type { DomainStore } from '../database/domain-store.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { NativeItemEntity } from './native-item-entity.js';
import type { DtoUser } from './dto-contracts.js';
import type { LibraryOptionsMap } from './options.js';

type Work<Result> = Result | PromiseLike<Result>;
type SegmentItem = Pick<NativeItemEntity, 'Id' | 'Type' | 'Path'> & { RunTimeTicks?: bigint | number | null; DateModified?: string | null };
type SegmentProvider = { name: string };
export interface SegmentLibrary {
  options: { libraryOptions?: LibraryOptionsMap; expandPath?(path: string | null): string | null | undefined };
  getCollectionFolders?(item: SegmentItem): Work<readonly SegmentItem[]>;
  withItemRecord<Result>(id: unknown, options: { user?: DtoUser | null }, operation: (item: SegmentItem) => Work<Result>): Promise<Result>;
}
interface SegmentServiceOptions {
  store: Pick<DomainStore<PostgresDatabase>, 'run'>;
  library: SegmentLibrary;
  providers?: () => readonly SegmentProvider[];
  skipperProjection?: boolean;
}
type SegmentInput = { Id: string; Type: number; StartTicks: bigint; EndTicks: bigint };
type DecodedSegment = ReturnType<typeof segmentDto>;
type SegmentSummary = { TotalRecordCount: number; StartIndex: number };
interface SegmentReadOptions<Result> {
  user?: DtoUser | null;
  includeSegmentTypes?: readonly number[] | null;
  signal?: AbortSignal;
  consume(summary: SegmentSummary, pages: AsyncIterable<readonly DecodedSegment[]>): Work<Result>;
}

export interface AnalyzableMediaItem {
  Id: string;
  Type: string | null;
  Path: string | null;
  SeasonId: string | null;
  IndexNumber: number | null;
  RunTimeTicks: bigint | null;
  DateModified: string | null;
  IsVirtualItem: boolean;
}

export interface AnalyzableChapter {
  Name?: string | null;
  StartPositionTicks?: bigint | number | null;
}

const analyzableColumns = [
  'Id',
  'Type',
  'Path',
  'SeasonId',
  'IndexNumber',
  'RunTimeTicks',
  'DateModified',
  'IsVirtualItem',
] as const;

export const mediaSegmentTypes = Object.freeze(['Unknown', 'Commercial', 'Preview', 'Recap', 'Outro', 'Intro']);
const columns = tableDefinition('MediaSegments').columns;
export const mediaSegmentProviderId = (name: string) => md5Guid(lowerInvariant(name));
export const embyMarkerProviderName = 'Emby Chapter Markers';
export const introSkipperProviderName = 'Intro Skipper';
export const analysisProviderName = 'MediaManager Intro and Credits';

// Native Web reads MediaSourceInfo.HasSegments before requesting the segments.
// Use the same authoritative plugin rows for this flag and for the playback API.
export async function readProjectedSegmentFlags(db: PostgresDatabase, ids: readonly string[],
  options: { disabledProviderIds?: readonly string[]; skipperDisabled?: boolean } = {}): Promise<readonly (readonly [string, boolean])[]> {
  const control = q(db.controlSchema), native = q(db.schemaName), sql = nativeTextSql(db.schemaName);
  const disabled = (options.disabledProviderIds ?? []).map(id => idKey(id));
  const skipperKey = idKey(mediaSegmentProviderId(introSkipperProviderName));
  const skipperDisabled = options.skipperDisabled === true || disabled.includes(skipperKey);
  const disabledClause = disabled.length ? ` AND NOT (${sql.guidKey('s."SegmentProviderId"')} = ANY($3::text[]))` : '';
  const values: unknown[] = [
    ids.map(id => nativeTextBytes(nativeGuid(id))),
    nativeTextBytes(mediaSegmentProviderId(introSkipperProviderName)),
  ];
  if (disabled.length) values.push(disabled);
  const { rows } = await db.client.query<{ item: Buffer; present: boolean }>(`SELECT item, (
    EXISTS(SELECT 1 FROM ${native}."MediaSegments" s WHERE ${sql.guidKey('s."ItemId"')}=${sql.guidKey('item')}${disabledClause} AND (${sql.guidKey('s."SegmentProviderId"')}<>${sql.guidKey('$2::bytea')} OR s."Type" NOT IN (1,2,3,4,5)))
    ${skipperDisabled ? '' : `OR EXISTS(SELECT 1 FROM ${control}.intro_skipper_segments p WHERE ${sql.guidKey('p.item_id')}=${sql.guidKey('item')})`}
    ) AS present FROM unnest($1::bytea[]) AS requested(item)`, values);
  return rows.map(row => [idKey(row.item.toString('utf8')), row.present]);
}

function readAndCloseFailure(primary: unknown, cleanup: unknown) {
  const keys = ['code', 'status', 'statusCode'] as const;
  const failure: AggregateError & Partial<Record<(typeof keys)[number], unknown>> =
    new AggregateError([primary, cleanup], 'Media segment read and cursor cleanup failed.', { cause: primary });
  if (primary !== null && (typeof primary === 'object' || typeof primary === 'function')) for (const key of keys) {
    // Preserve public error metadata without allowing a hostile getter or
    // proxy to replace the actual read rejection or cleanup order.
    try { if (key in primary) failure[key] = failureProperty(primary, key); } catch { }
  }
  return failure;
}

function segmentDto(raw: Readonly<Record<string, unknown>>) {
  const row = Object.fromEntries(columns.map(column => [column.name, decodeValue(column, raw[column.name], 'postgres')]));
  return { Id: wireGuid(row.Id), ItemId: wireGuid(row.ItemId), Type: failureProperty(mediaSegmentTypes, String(row.Type)) ?? row.Type,
    StartTicks: row.StartTicks, EndTicks: row.EndTicks };
}

// Provider identities only filter existing rows. This read service never invokes
// analysis, extraction, Supports, or a provider's generation/cleanup methods.
export class MediaSegmentService {
  declare readonly store: SegmentServiceOptions['store'];
  declare readonly library: SegmentLibrary;
  declare readonly providers: NonNullable<SegmentServiceOptions['providers']>;
  declare readonly skipperProjection: boolean;
  constructor({ store, library, providers = () => [], skipperProjection = false }: SegmentServiceOptions) {
    Object.assign(this, { store, library, providers, skipperProjection });
  }

  async disabledProviderNames(item: SegmentItem) {
    let folder: SegmentItem | undefined = item;
    if (item.Type !== 'CollectionFolder') {
      if (!this.library.getCollectionFolders) throw new TypeError('Reading segment provider settings requires a collection folder lookup.');
      const folders = await this.library.getCollectionFolders(item);
      folder = folders.find(value => value.Type === 'CollectionFolder');
    }
    const options = this.library.options.libraryOptions;
    const libraryOptions = (options instanceof Map ? options.get(idKey(folder?.Id)) ?? (folder && options.get(folder.Id))
      : options?.[folder?.Id ?? 'undefined'] ?? options?.[idKey(folder?.Id)]) ?? defaultLibraryOptions();
    return (libraryOptions.DisabledMediaSegmentProviders ?? []).filter(name => name != null);
  }

  async disabledProviders(item: SegmentItem) {
    return (await this.disabledProviderNames(item)).map(ordinalIgnoreCaseKey);
  }

  async providerEnabled(itemId: unknown, name: string) {
    return this.library.withItemRecord(itemId, {}, async item => !(await this.disabledProviders(item)).includes(ordinalIgnoreCaseKey(name)));
  }

  async hasPublishedProvider(name: string) {
    return this.store.run(async db => {
      const { rows } = await db.client.query(`SELECT 1 FROM ${q(db.schemaName)}."MediaSegments"
        WHERE ${nativeTextSql(db.schemaName).guidKey('"SegmentProviderId"')}=$1 LIMIT 1`, [idKey(mediaSegmentProviderId(name))]);
      return rows.length > 0;
    });
  }

  async heldTypes(itemId: unknown, signal?: AbortSignal, connection?: PostgresDatabase, precomputedDisabled?: readonly string[]) {
    const normalizedId = nativeGuid(itemId);
    const disabledNames = precomputedDisabled ?? await this.library.withItemRecord(normalizedId, {}, item => this.disabledProviderNames(item));
    const disabledKeys = new Set(disabledNames.map(ordinalIgnoreCaseKey));
    const disabledProviderIds = new Set(disabledNames.map(name => idKey(mediaSegmentProviderId(name))));
    for (const provider of this.providers()) {
      if (disabledKeys.has(ordinalIgnoreCaseKey(provider.name))) disabledProviderIds.add(idKey(mediaSegmentProviderId(provider.name)));
    }
    const read = async (db: PostgresDatabase) => {
      const sql = nativeTextSql(db.schemaName), key = idKey(normalizedId);
      const { rows } = await db.client.query<{ Type: number; provider: string }>(`SELECT "Type", ${sql.guidKey('"SegmentProviderId"')} AS provider
        FROM ${q(db.schemaName)}."MediaSegments" WHERE ${sql.guidKey('"ItemId"')}=$1`, [key]);
      const held = new Set<number>();
      for (const row of rows) {
        if (disabledProviderIds.has(row.provider)) continue;
        held.add(row.Type);
      }
      const skipperDisabled = disabledKeys.has(ordinalIgnoreCaseKey(introSkipperProviderName));
      const table = q(db.controlSchema) + '."intro_skipper_protected"';
      if (this.skipperProjection && !skipperDisabled) {
        for (const { type } of (await db.client.query<{ type: number }>(`SELECT type FROM ${table} WHERE ${sql.guidKey('item_id')}=$1`, [key])).rows) held.add(type);
      }
      return held;
    };
    return connection ? read(connection) : this.store.run(read, { signal });
  }

  async countAnalyzableItems(types: readonly string[], { signal }: { signal?: AbortSignal } = {}): Promise<number> {
    if (!types.length) return 0;
    return this.store.run(async db => {
      const { rows } = await db.client.query<{ n: string }>(
        `SELECT COUNT(*) AS n FROM ${q(db.schemaName)}."BaseItems" WHERE "IsVirtualItem" IS FALSE AND "Type" = ANY($1::bytea[])`,
        [types.map(type => nativeTextBytes(type))],
      );
      return Number(rows[0].n);
    }, { signal });
  }

  async listAnalyzableItems(
    types: readonly string[],
    { afterId, limit = 32, signal }: { afterId?: string; limit?: number; signal?: AbortSignal } = {},
  ): Promise<readonly AnalyzableMediaItem[]> {
    if (!types.length) return [];
    return this.store.run(
      db => db.rows('BaseItems', {
        where: { IsVirtualItem: false },
        whereIn: { Type: [...types] },
        columns: analyzableColumns,
        after: afterId ? { Id: afterId } : undefined,
        limit,
      }) as Promise<readonly AnalyzableMediaItem[]>,
      { signal },
    );
  }

  async listItemChapters(itemId: string, { signal }: { signal?: AbortSignal } = {}): Promise<readonly AnalyzableChapter[]> {
    return this.store.run(
      db => db.rows('Chapters', { columns: ['Name', 'StartPositionTicks'], where: { ItemId: itemId },
        orderBy: [{ column: 'ChapterIndex' }] }) as Promise<readonly AnalyzableChapter[]>,
      { signal },
    );
  }

  async listSeasonPeerItems(
    item: { SeasonId?: string | null; Type: string; IndexNumber: number },
    { limit = 12, signal }: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<readonly AnalyzableMediaItem[]> {
    const seasonId = item.SeasonId;
    if (typeof seasonId !== 'string' || !nonemptyId(seasonId)) return [];
    const normalizedSeason = idKey(seasonId);
    return this.store.run(async db => {
      const sql = nativeTextSql(db.schemaName);
      const result = await db.client.query<{ Id: Buffer }>(
        `SELECT "Id" FROM ${q(db.schemaName)}."BaseItems" `
        + `WHERE ${sql.guidKey('"SeasonId"')}=$1 AND "Type"=$2 AND "IsVirtualItem" IS FALSE AND "IndexNumber"<>$3 `
        + `ORDER BY abs("IndexNumber"::bigint-$3::bigint),"IndexNumber","Id" LIMIT $4`,
        [normalizedSeason, nativeTextBytes(item.Type), item.IndexNumber, limit],
      );
      const ids = result.rows.map(row => row.Id.toString('utf8'));
      if (!ids.length) return [];
      const rows = await db.rows('BaseItems', { whereIn: { Id: ids }, columns: analyzableColumns }) as readonly AnalyzableMediaItem[];
      const byId = new Map(rows.map(row => [row.Id, row]));
      return ids.map(id => byId.get(id)).filter((row): row is AnalyzableMediaItem => row !== undefined);
    }, { signal });
  }

  async existingItemIds(ids: readonly string[], { signal }: { signal?: AbortSignal } = {}): Promise<ReadonlySet<string>> {
    if (!ids.length) return new Set();
    return this.store.run(async db => {
      const sql = nativeTextSql(db.schemaName);
      const normalized = [...new Set(ids.map(id => idKey(id)).filter(Boolean))];
      if (!normalized.length) return new Set<string>();
      const { rows } = await db.client.query<{ key: string }>(
        `SELECT ${sql.guidKey('"Id"')} AS key FROM ${q(db.schemaName)}."BaseItems" WHERE ${sql.guidKey('"Id"')} = ANY($1::text[])`,
        [normalized],
      );
      const present = new Set(rows.map(row => row.key));
      return new Set(ids.filter(id => present.has(idKey(id))));
    }, { signal });
  }

  async saveMissing(item: SegmentItem, provider: string, candidates: readonly SegmentInput[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    const normalizedId = nativeGuid(item.Id);
    const disabledNames = await this.library.withItemRecord(normalizedId, {}, record => this.disabledProviderNames(record));
    signal?.throwIfAborted();
    if (disabledNames.map(ordinalIgnoreCaseKey).includes(ordinalIgnoreCaseKey(provider))) return;
    const expand = this.library.options.expandPath ?? ((value: string | null) => value);
    return this.store.run(db => db.transaction(async tx => {
      const rows = await loadPostgresRowsByIds(tx, [normalizedId], { signal });
      const current = rows.find(row => row.Id === normalizedId) ?? rows[0];
      const currentRuntime = current?.RunTimeTicks == null ? null : BigInt(current.RunTimeTicks);
      const expectedRuntime = item.RunTimeTicks == null ? null : BigInt(item.RunTimeTicks);
      if (!current || expand(current.Path) !== expand(item.Path) || currentRuntime !== expectedRuntime
        || dateTicks(current.DateModified) !== dateTicks(item.DateModified)) return;
      const held = await this.heldTypes(normalizedId, signal, tx, disabledNames);
      for (const { Id, Type, StartTicks, EndTicks } of candidates) {
        signal?.throwIfAborted();
        if (held.has(Type) || StartTicks < 0n || EndTicks <= StartTicks || EndTicks > (currentRuntime ?? 0n)) continue;
        await tx.insert('MediaSegments', { Id, Type, StartTicks, EndTicks, ItemId: current.Id, SegmentProviderId: mediaSegmentProviderId(provider) });
      }
      signal?.throwIfAborted();
    }, { writeLockTables: ['MediaSegments'], signal }), { signal });
  }

  read<Result>(itemId: unknown, { user = null, includeSegmentTypes = null, signal, consume }: SegmentReadOptions<Result>): Promise<Result> {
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
      const values: unknown[] = [idKey(selected.itemId), selected.providerIds.map(idKey)];
      const sql = nativeTextSql(database.schemaName);
      const typeFilter = includeSegmentTypes === null ? '' : ' AND segment."Type" = ANY($3::integer[])';
      if (includeSegmentTypes !== null) values.push(includeSegmentTypes);
      // The cursor freezes the full SQL selection/count while Node retains at
      // most one 128-row page. SQLite's equal-start rowid order survives exchange.
      let cursorCleanup: unknown, cursorCleanupFailed = false;
      try { return await database.transaction(async () => {
        const usePrivate = this.skipperProjection && selected.providerIds.includes(mediaSegmentProviderId(introSkipperProviderName));
        if (usePrivate) {
          values.push(idKey(mediaSegmentProviderId(introSkipperProviderName)));
          const skipper = '$' + values.length;
          const ctl = q(database.controlSchema);
          const skipperColumns: Record<string, string> = { Id: 'p.id', ItemId: 'p.item_id', Type: 'p.type',
            StartTicks: 'p.start_ticks', EndTicks: 'p.end_ticks', SegmentProviderId: sql.fromProjection(`${skipper}::text`) };
          await database.client.query(`DECLARE media_segment_entries NO SCROLL CURSOR FOR
            SELECT segment.*,count(*) OVER () AS "__count" FROM (
              SELECT ${columns.map(c => 's.' + q(c.name)).join(',')},o.position FROM ${q(database.schemaName)}."MediaSegments" s
              JOIN ${ctl}.media_segment_order o ON o.segment_id=s."Id"
              WHERE ${sql.guidKey('s."ItemId"')}=$1 AND ${sql.guidKey('s."SegmentProviderId"')}=ANY($2::text[])
                AND (${sql.guidKey('s."SegmentProviderId"')}<>${skipper} OR s."Type" NOT IN (1,2,3,4,5))
              UNION ALL SELECT ${columns.map(c => skipperColumns[c.name]).join(',')},
                coalesce(o.position, p.position+4611686018427387904) FROM ${ctl}.intro_skipper_segments p
                LEFT JOIN ${ctl}.media_segment_order o ON o.segment_id=p.id WHERE ${sql.guidKey('p.item_id')}=$1
            ) segment WHERE true${typeFilter} ORDER BY segment."StartTicks",segment.position,segment."Id"`, values);
        } else await database.client.query(`DECLARE media_segment_entries NO SCROLL CURSOR FOR
          SELECT ${columns.map(column => `segment.${q(column.name)}`).join(', ')}, count(*) OVER () AS "__count"
          FROM ${q(database.schemaName)}."MediaSegments" segment
          JOIN ${q(database.controlSchema)}."media_segment_order" sequence ON sequence.segment_id = segment."Id"
          WHERE ${sql.guidKey('segment."ItemId"')} = $1 AND ${sql.guidKey('segment."SegmentProviderId"')} = ANY($2::text[])${typeFilter}
          ORDER BY segment."StartTicks", sequence.position`, values);
        let failed = false, primary: unknown;
        try {
          const fetch = async () => {
            signal?.throwIfAborted();
            const rows = (await database.client.query<Record<string, unknown>>('FETCH FORWARD 128 FROM media_segment_entries')).rows;
            signal?.throwIfAborted(); return rows;
          };
          let first: Record<string, unknown>[] | null = await fetch();
          const count = Number(first[0]?.__count ?? 0);
          async function* pages() {
            let rows = first; first = null;
            if (!rows) throw new TypeError('Media segment pages have already been consumed.');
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
