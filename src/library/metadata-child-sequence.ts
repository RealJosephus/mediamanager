import { randomUUID } from 'node:crypto';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
import { quoteIdentifier as q } from '../database/model.js';
import { decodeNativeTextBytes, nativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { dropPostgresTemporaryTables } from '../database/postgres-temporary-tables.js';
import { clrWhitespaceCharacters } from '../metadata/whitespace.js';
import { releasePostgresSearchCollation, resolvePostgresSearchCollation } from './postgres-search-provider.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQuerySql } from '../database/postgres-item-query-contracts.js';
import type { NativeTextCell } from '../database/native-text.js';
import type { MetadataStore } from '../metadata/persistence.js';
import type { ExactInteger } from '../storage/range.js';
import type { CohortLinkStore, NativeItemCohort } from './native-item-cohort.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';

type Work<Result> = Result | PromiseLike<Result>;

export interface OrderedMetadataMemberRow {
  position: ExactInteger;
  Name: string | null;
  ParentIndexNumber: number | null;
  IndexNumber: number | null;
  RunTimeTicks: ExactInteger | null;
  ProductionYear: number | null;
}

interface RawOrderedMemberRow {
  position: ExactInteger;
  Name: NativeTextCell | null;
  ParentIndexNumber: number | null;
  IndexNumber: number | null;
  RunTimeTicks: ExactInteger | null;
  ProductionYear: number | null;
}

export interface MetadataChildSequence {
  pages(): AsyncIterable<readonly NativeItemEntity[]>;
  withItemAtOrdinal<Result>(ordinal: bigint, operation: (item: NativeItemEntity | null) => Work<Result>): Promise<Result>;
  count(): Promise<bigint>;
  some(predicate: (item: NativeItemEntity) => unknown): Promise<boolean>;
  forEachOrdered(mode: 'tracks' | 'albums', visit: (row: OrderedMetadataMemberRow) => Work<void>): Promise<void>;
  aggregationSession<Result>(operation: (session: PostgresDatabase, source: { plan: ItemQuerySql }) => Work<Result>): Promise<Result>;
  close(): Promise<void>;
}

const scalarColumns = Object.freeze({
  Id: 'bytea', Type: 'bytea', ItemType: 'bytea', ParentId: 'bytea', OwnerId: 'bytea', Path: 'bytea', Name: 'bytea', SortName: 'bytea', ForcedSortName: 'bytea',
  SeasonId: 'bytea', SeriesId: 'bytea', PresentationUniqueKey: 'bytea', SeriesPresentationUniqueKey: 'bytea', LocationType: 'bytea', SourceType: 'bytea',
  OfficialRating: 'bytea', CustomRating: 'bytea', Album: 'bytea', PremiereDate: 'bytea', DateCreated: 'bytea', DateLastMediaAdded: 'bytea',
  IsFolder: 'boolean', IsVirtualItem: 'boolean', ProductionYear: 'integer', ParentIndexNumber: 'integer', IndexNumber: 'integer', IndexNumberEnd: 'integer',
  AirsAfterSeasonNumber: 'integer', AirsBeforeSeasonNumber: 'integer', AirsBeforeEpisodeNumber: 'integer', RunTimeTicks: 'bigint',
  Genres: 'bytea[]', Studios: 'bytea[]', Artists: 'bytea[]', AlbumArtists: 'bytea[]',
  MusicBrainzAlbumArtist: 'bytea', MusicBrainzAlbum: 'bytea', MusicBrainzReleaseGroup: 'bytea'
});

/** Each yielded page owns its exact typed entities until the consumer advances
 * or returns. The whole captured relation stays owned until explicit close. */
export function metadataChildSequence(cohort: NativeItemCohort, _linkedChildren: CohortLinkStore,
  store: Pick<MetadataStore, 'run'>): MetadataChildSequence {
  let closed = false;
  const active = () => { if (closed) throw new Error('The metadata child sequence has been released.'); };
  async function* pages() {
    active();
    for (let after = 0n; ;) {
      const page = await cohort.page({ after, limit: 128 });
      try {
        if (!page.entries.length) return;
        after = page.entries[page.entries.length - 1].Ordinal;
        yield page.entries.map(entry => entry.item);
      } finally { await page.release(); }
    }
  }
  function aggregationSession<Result>(operation: (session: PostgresDatabase, source: { plan: ItemQuerySql }) => Work<Result>) {
    active();
    return store.run(async session => {
      const table = q('mm_metadata_projection_' + randomUUID().replaceAll('-', ''));
      const fields = Object.entries(scalarColumns);
      return withCleanup(async () => {
        await session.client.query(`CREATE TEMP TABLE ${table}("Ordinal" bigint PRIMARY KEY,${fields.map(([field, type]) => `${q(field)} ${type}`).join(',')})`);
        let ordinal = 0n;
        for await (const page of pages()) {
          const rows = page.map(item => [++ordinal, ...fields.map(([field, type]) => {
            let value = field === 'Type' ? item.NativeType : field === 'ItemType' ? item.Type : item[field];
            if (field.startsWith('MusicBrainz')) {
              const key = Object.keys(item.ProviderIds ?? {}).find(key => key.toUpperCase() === field.toUpperCase());
              value = item.ProviderIds?.[String(key)] || null;
            }
            if (value == null) return null;
            if (type === 'bytea[]') {
              if (!Array.isArray(value)) throw new TypeError('value.map is not a function');
              return value.map((entry: unknown) => entry == null ? null : nativeTextBytes(entry));
            }
            return type === 'bytea' ? nativeTextBytes(String(value)) : value;
          })]);
          const values = rows.flat(), width = fields.length + 1;
          await session.client.query({ text: `INSERT INTO ${table} VALUES ${rows.map((_, row) => '(' + Array.from({ length: width }, (_, column) => '$' + (row * width + column + 1)).join(',') + ')').join(',')}`, values });
        }
        return operation(session, { plan: Object.freeze({ text: `SELECT * FROM ${table} ORDER BY "Ordinal"`, values: Object.freeze([]) }) });
      }, [() => dropPostgresTemporaryTables(session, [table])], 'Metadata child projection cleanup failed.');
    });
  }
  return Object.freeze({ pages,
    async withItemAtOrdinal<Result>(ordinal: bigint, operation: (item: NativeItemEntity | null) => Work<Result>) {
      active(); if (typeof ordinal!=='bigint'||ordinal<=0n) throw new TypeError('A positive bigint ordinal is required.');
      const page=await cohort.page({after:ordinal-1n,limit:1});
      let primary: unknown, operationFailed=false;
      try { const entry=page.entries[0]; return await operation(entry?.Ordinal===ordinal?entry.item:null); }
      catch(error) {primary=error;operationFailed=true;throw error;}
      finally {
        try {await page.release();}
        catch(cleanup) {
          if (operationFailed) {
            const message = failureProperty(primary, 'message');
            throw new AggregateError([primary, cleanup], message == null ? 'Metadata child callback and release failed.' : `${message}`, { cause: primary });
          }
          throw cleanup;
        }
      }
    },
    count() { active(); return cohort.count(); },
    async some(predicate: (item: NativeItemEntity) => unknown) { for await (const page of pages()) for (const item of page) if (await predicate(item)) return true; return false; },
    async forEachOrdered(mode: 'tracks' | 'albums', visit: (row: OrderedMetadataMemberRow) => Work<void>) {
      active();
      await aggregationSession(async (session, { plan }) => {
        const text = nativeTextSql(session.schemaName);
        const collation = await resolvePostgresSearchCollation(session, new Intl.Collator().resolvedOptions().locale);
        let primaryError: unknown;
        const cleanupErrors: unknown[] = [];
        try {
          const trim = "'" + clrWhitespaceCharacters.replaceAll("'", "''") + "'";
          const culture = (value: string) => `replace(replace(${value},chr(1)||'0',''),chr(1)||'1','') COLLATE ${q(collation.schema)}.${q(collation.name)}`;
          const name = `btrim(${text.projection('"Name"')},${trim})`;
          const sort = `COALESCE(NULLIF(btrim(${text.projection('"SortName"')},${trim}),''),${name},'')`;
          const nameSort = culture(name), sortValue = culture(sort);
          const order = mode === 'tracks'
            ? `COALESCE("ParentIndexNumber",0),COALESCE("IndexNumber",0),${sortValue},${nameSort} NULLS FIRST,"Ordinal"`
            : `COALESCE("ProductionYear",0),${sortValue},${nameSort} NULLS FIRST,"Ordinal"`;
          const ordered = q('mm_nfo_members_' + randomUUID().replaceAll('-', ''));
          try {
            await session.client.query(`CREATE TEMP TABLE ${ordered} AS WITH source AS (${plan.text}) SELECT source.*,row_number() OVER(ORDER BY ${order}) AS position FROM source`);
            await session.client.query(`CREATE UNIQUE INDEX ON ${ordered}(position)`);
            for (let after = 0n; ;) {
              const page = (await session.client.query<RawOrderedMemberRow>(`SELECT * FROM ${ordered} WHERE position>$1 ORDER BY position LIMIT 128`, [after])).rows;
              if (!page.length) break;
              for (const row of page) {
                await visit({ ...row, Name: row.Name == null ? null : decodeNativeTextBytes(row.Name) });
              }
              after = BigInt(page[page.length - 1].position);
            }
          } catch (error) { primaryError = error; throw error; }
          finally {
            try { await session.client.query(`DROP TABLE IF EXISTS ${ordered}`); }
            catch (error) {
              const failure: Readonly<Record<string, unknown>> = Object(error);
              if (!(primaryError && session.inTransaction && failure.code === '25P02')) { cleanupErrors.push(error); session.discardConnection(error); }
            }
          }
        } catch (error) { primaryError ??= error; throw error; }
        finally { await releasePostgresSearchCollation(collation, primaryError, cleanupErrors); }
      });
    },
    aggregationSession,
    async close() { if (closed) return; closed = true; await cohort.release(); }
  });
}
