import { randomUUID } from 'node:crypto';
import { quoteIdentifier as q, tableDefinition } from '../database/model.js';
import { decodeValue } from '../database/values.js';
import { buildPostgresItemPageQuery } from '../database/postgres-item-query.js';
import { deletePostgresOrphanItemValues } from '../database/postgres-persistence-query.js';
import { MetadataImageAssets } from '../metadata/image-assets.js';
import { mapRecord } from './records.js';
import { nativePlaylistIsFile, setNativePlaylistFileState } from './native-path.js';
import { failureProperty } from '../core/operation-failure.js';
import type { DomainStore } from '../database/domain-store.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresItemQuery } from '../database/postgres-item-query-contracts.js';
import type { ExternalDataManager } from './external-data.js';
import type { MetadataImageAssetOptions } from '../metadata/image-assets.js';
import type { NativeItemEntity } from './native-item-entity.js';

type ScanOperation = { signal?: AbortSignal; reportProgress?(value: number): void };
type MaintenanceStore = Pick<DomainStore<PostgresDatabase>, 'run' | 'transaction'>;
type MaintenanceRow = Record<string, unknown> & { __ordinal: bigint | string };
interface CleanDatabaseOptions extends Pick<MetadataImageAssetOptions, 'vfs' | 'identityMap'> {
  store: MaintenanceStore;
  library: { options: Pick<MetadataImageAssetOptions, 'fileSystem'> & { expandPath?(path: string | null): string | null | undefined };
    getLiveMediaSources(item: NativeItemEntity): readonly { Id: string }[] | PromiseLike<readonly { Id: string }[]> };
  itemCreation: { getItemById(id: unknown): Promise<NativeItemEntity | null | undefined>;
    recordRepositorySnapshot(item: NativeItemEntity, snapshot: object): unknown };
  itemDeletion: { deleteItem(item: NativeItemEntity, options: { DeleteFileLocation: false }, parent: undefined, notifyParent: false): unknown };
  externalData: Pick<ExternalDataManager, 'metadataPath' | 'dataPath' | 'trickplayPath' | 'deleteItemFiles'>;
  logger?: { debug?(detail: string): unknown; info?(detail: string): unknown; warn?(detail: string): unknown };
}

export class RefreshDatabaseStatisticsPostScanTask {
  readonly store: Pick<MaintenanceStore, 'run'>;
  readonly name: string;
  constructor(store: Pick<MaintenanceStore, 'run'>) { this.store = store; this.name = 'RefreshDatabaseStatistics'; }

  async run({ signal, reportProgress }: ScanOperation & { reportProgress(value: number): void }) {
    await this.store.run(db => db.refreshLibraryStatistics({ signal }), { signal });
    reportProgress(100);
  }
}

/** Capture selection in PostgreSQL while each ordinary deletion retains its
 * own file, persistence and event boundaries. */
export class CleanDatabasePostScanTask {
  declare readonly store: MaintenanceStore;
  declare readonly library: CleanDatabaseOptions['library'];
  declare readonly itemCreation: CleanDatabaseOptions['itemCreation'];
  declare readonly itemDeletion: CleanDatabaseOptions['itemDeletion'];
  declare readonly externalData: CleanDatabaseOptions['externalData'];
  declare readonly logger: NonNullable<CleanDatabaseOptions['logger']>;
  declare readonly name: string;
  readonly assets: MetadataImageAssets;

  constructor(options: CleanDatabaseOptions) {
    const { store, library, itemCreation, itemDeletion, externalData, vfs, identityMap, logger = {} } = options;
    if (!store || typeof library?.getLiveMediaSources !== 'function' || typeof itemCreation?.getItemById !== 'function'
      || typeof itemDeletion?.deleteItem !== 'function' || typeof externalData?.deleteItemFiles !== 'function') {
      throw new TypeError('Database maintenance requires live items, media sources and ordinary deletion.');
    }
    Object.assign(this, { store, library, itemCreation, itemDeletion, externalData, logger, name: 'CleanDatabase' });
    this.assets = new MetadataImageAssets({ fileSystem: library.options.fileSystem, vfs, identityMap,
      get metadataPath() { return options.externalData.metadataPath; },
      get stateRoots() { return [options.externalData.dataPath, options.externalData.trickplayPath].filter((value): value is string => Boolean(value)); } });
  }

  run({ signal, reportProgress = () => {} }: ScanOperation = {}) {
    // Native selection precedes the first cancellation check, even when empty.
    return this.store.run(async db => {
      const prefix = 'mm_clean_' + randomUUID().replaceAll('-', '');
      const dead = q(prefix + '_dead'), playlists = q(prefix + '_playlists');
      const baseItems = `${q(db.schemaName)}.${q('BaseItems')}`;
      const columns = tableDefinition('BaseItems').columns;
      const selected = (query: PostgresItemQuery) => buildPostgresItemPageQuery(db, query, { groupByPresentationKey: false, includeOrdinal: true });
      const pages = async function* (relation: string) {
        let ordinal = 0n;
        while (true) {
          const rows = (await db.client.query<MaintenanceRow>({ text: `/* database-maintenance-page */ SELECT * FROM ${relation}
            WHERE "__ordinal" > $1 ORDER BY "__ordinal" LIMIT 128`, values: [ordinal] })).rows;
          if (!rows.length) return;
          yield rows;
          ordinal = BigInt(rows[rows.length - 1].__ordinal);
          if (rows.length < 128) return;
        }
      };
      const count = async (relation: string) => {
        const value = Number((await db.client.query<{ Count: bigint | string }>(`SELECT count(*) AS "Count" FROM ${relation}`)).rows[0].Count);
        if (!Number.isSafeInteger(value)) throw new Error('PostgreSQL returned an invalid maintenance item count.');
        return value;
      };
      let failed = false;
      try {
        const deadPlan = selected({ hasdeadparentid: true });
        await db.client.query({ text: `/* database-maintenance-dead */ CREATE TEMP TABLE ${dead} AS
          SELECT "Id", "__ordinal" FROM (${deadPlan.text}) selected WHERE "Id" IS NOT NULL`,
          values: [...deadPlan.values] });
        await db.client.query(`CREATE INDEX ON ${dead} ("__ordinal")`);
        const deadCount = await count(dead);
        this.logger.debug?.(`Cleaning ${deadCount + 1} items with dead parents`);
        let completed = 0;
        for await (const rows of pages(dead)) for (const row of rows) {
          signal?.throwIfAborted();
          const item = await this.itemCreation.getItemById(row.Id);
          if (item) {
            this.logger.info?.(`Cleaning item ${item.Name ?? ''} type: ${item.Type} path: ${item.Path ?? ''}`);
            for (const source of await this.library.getLiveMediaSources(item)) {
              const sourceItem = await this.itemCreation.getItemById(source.Id);
              if (!sourceItem) continue;
              await this.externalData.deleteItemFiles(sourceItem, {
                onError: (error, folder) => this.logger.warn?.(`Failed to remove ${folder}: ${failureProperty(error, 'message')}`),
              });
            }
            await this.itemDeletion.deleteItem(item, { DeleteFileLocation: false }, undefined, false);
          }
          reportProgress((++completed / (deadCount + 1) * 100 / 2) * 0.8);
        }
        await this.store.transaction(async transaction => {
          await deletePostgresOrphanItemValues(transaction);
          reportProgress((50 / 2 + 50) * 0.8);
          signal?.throwIfAborted();
        }, { signal });
        reportProgress(80);
        reportProgress(80);

        // GetItemList captures scalar entity values before deleting any member.
        // Keep the full rows in SQL so an earlier deletion cannot replace a
        // later object's source frame, including across a page boundary.
        const playlistPlan = selected({ includeitemtypes: ['Playlist'], recursive: true });
        await db.client.query({ text: `/* database-maintenance-playlists */ CREATE TEMP TABLE ${playlists} AS
          WITH selected AS MATERIALIZED (${playlistPlan.text})
          SELECT item.*, selected."__ordinal" FROM selected JOIN ${baseItems} item ON item."Id" = selected."Id"
          WHERE selected."Id" IS NOT NULL`, values: [...playlistPlan.values] });
        await db.client.query(`CREATE INDEX ON ${playlists} ("__ordinal")`);
        const playlistCount = Math.max(await count(playlists), 1);
        completed = 0;
        for await (const rows of pages(playlists)) for (const row of rows) {
          signal?.throwIfAborted();
          const frame = Object.fromEntries(columns.map(column => [column.name, decodeValue(column, row[column.name], 'postgres')]));
          const item = mapRecord(frame);
          if (item?.Type !== 'Playlist') continue;
          item.Path = this.library.options?.expandPath?.(item.Path) ?? item.Path;
          this.itemCreation.recordRepositorySnapshot(item, frame);
          if (nativePlaylistIsFile(item)) {
            if (item.Path == null) throw new TypeError('An external playlist requires a file path.');
            let entry;
            try { entry = await this.assets.stat(item.Path); }
            catch (error) { if (failureProperty(error, 'code') !== 'not-found') throw error; }
            setNativePlaylistFileState(item, entry?.kind !== 'directory');
            if (!entry) {
              this.logger.info?.(`Removing file-based playlist ${item.Name ?? ''} because source file ${item.Path} no longer exists`);
              await this.itemDeletion.deleteItem(item, { DeleteFileLocation: false }, undefined, false);
            }
          }
          reportProgress(80 + (++completed / playlistCount * 100) * 0.2);
        }
        reportProgress(100);
      } catch (error) { failed = true; throw error; }
      finally {
        if (!db.connectionReleaseError) {
          try { await db.client.query(`DROP TABLE IF EXISTS ${playlists}, ${dead}`); }
          catch (cleanupError) {
            db.discardConnection?.(cleanupError);
            if (!failed) throw cleanupError;
          }
        }
      }
    });
  }
}
