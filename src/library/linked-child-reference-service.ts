import { randomUUID } from 'node:crypto';
import { serialize, deserialize } from 'node:v8';
import { isDeepStrictEqual } from 'node:util';
import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextBytes, decodeNativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { ItemUpdateType } from '../metadata/save-manager.js';
import { StorageError } from '../storage/errors.js';
import { nativeGuid } from '../users/native.js';
import { sameId } from './records.js';
import { failureProperty } from '../core/operation-failure.js';
import type { DomainStore } from '../database/domain-store.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { LibraryMetadataContext } from './metadata-context.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { FolderWork, NativeItemBorrower } from './postgres-folder-contracts.js';
import type { PostgresLinkedChildrenStore } from './postgres-linked-children.js';

type ReferenceContext = Pick<LibraryMetadataContext, 'item' | 'snapshot' | 'dispose'>;
type ReferenceLinks = Pick<PostgresLinkedChildrenStore, 'pages' | 'recordResolution'>
  & Partial<Pick<PostgresLinkedChildrenStore, 'admitHandleOperation'>>;
type ReferenceServiceOptions<Loaded extends ReferenceContext> = {
  store: Pick<DomainStore<PostgresDatabase>, 'serializeWrites'>;
  itemCreation: NativeItemBorrower & { linkedChildren: ReferenceLinks };
  loadContext(id: string, options: { includeChildren: false; draft?: NativeItemEntity }): FolderWork<Loaded>;
  updates: {
    preflightMetadataSavers(loaded: NoInfer<Loaded>, reason: number): FolderWork<unknown>;
    runMetadataSavers(loaded: NoInfer<Loaded>, reason: number): FolderWork<unknown>;
  };
};
type ParentRow = { Ordinal: bigint; ParentId: Buffer; snapshot: Buffer | null; writable: boolean };

const missing = (error: unknown) => failureProperty(error, 'status') === 404
  || failureProperty(error, 'statusCode') === 404 || failureProperty(error, 'code') === 'not-found';

export class LinkedChildReferenceService<Loaded extends ReferenceContext = LibraryMetadataContext> {
  declare readonly store: ReferenceServiceOptions<Loaded>['store'];
  declare readonly itemCreation: ReferenceServiceOptions<Loaded>['itemCreation'];
  declare readonly loadContext: ReferenceServiceOptions<Loaded>['loadContext'];
  declare readonly updates: ReferenceServiceOptions<Loaded>['updates'];

  constructor({ store, itemCreation, loadContext, updates }: ReferenceServiceOptions<Loaded>) {
    if (!store || !itemCreation || !loadContext || !updates) throw new TypeError('Linked references require native lifecycle services.');
    Object.assign(this, { store, itemCreation, loadContext, updates });
  }

  async reroute(fromChildId: unknown, toChildId: unknown) {
    const fromId = nativeGuid(fromChildId), toId = nativeGuid(toChildId);
    if (fromId === toId) return;
    return this.store.serializeWrites(async db => {
      const sql = nativeTextSql(db.schemaName), table = `${q(db.schemaName)}.${q('LinkedChildren')}`;
      const prefix = 'mm_refs_' + randomUUID().replaceAll('-', ''), links = q(prefix + '_links'), parents = q(prefix + '_parents');
      const from = fromId.replaceAll('-', '').toLowerCase(), to = toId.replaceAll('-', '').toLowerCase();
      const selection = `SELECT * FROM ${table} WHERE ${sql.guidKey('"ChildId"')}=ANY($1::text[])`;
      const each = async (operation: (row: ParentRow) => FolderWork<void>) => {
        for (let after = 0n; ;) {
          const page = (await db.client.query<ParentRow>(`SELECT * FROM ${parents} WHERE "Ordinal">$1 ORDER BY "Ordinal" LIMIT 128`, [after])).rows;
          if (!page.length) break;
          for (const row of page) await operation(row);
          after = BigInt(page[page.length - 1].Ordinal);
        }
      };
      let failed = false, primaryError: unknown;
      try {
        await db.client.query({ text: `CREATE TEMP TABLE ${links} AS ${selection}`, values: [[from, to]] });
        await db.client.query(`CREATE TEMP TABLE ${parents} AS SELECT row_number() OVER(ORDER BY "ParentId") AS "Ordinal","ParentId",NULL::bytea AS snapshot,FALSE AS writable FROM ${links} WHERE "ChildType"=0 AND ${sql.guidKey('"ChildId"')}=$1 GROUP BY "ParentId"`, [from]);
        await each(async row => {
          const id = decodeNativeTextBytes(row.ParentId, 'runtime');
          let loaded: Loaded;
          try { loaded = await this.loadContext(id, { includeChildren: false }); }
          catch (error) { if (missing(error)) return; throw error; }
          try {
            if (!loaded?.item || !loaded.snapshot) throw new TypeError('Linked reference preflight requires an authoritative snapshot.');
            if (loaded.item.IsFolder) await this.updates.preflightMetadataSavers(loaded, ItemUpdateType.MetadataEdit);
            await db.client.query(`UPDATE ${parents} SET snapshot=$2,writable=$3 WHERE "Ordinal"=$1`,
              [row.Ordinal, serialize(loaded.snapshot), loaded.item.IsFolder === true]);
          } finally { await loaded.dispose(); }
        });
        if (!(await db.client.query<{ any: boolean }>(`SELECT EXISTS(SELECT 1 FROM ${parents}) AS any`)).rows[0].any) return;
        const changed = (await db.client.query<{ changed: boolean }>({ text: `WITH current AS (${selection}) SELECT EXISTS((SELECT * FROM current EXCEPT ALL SELECT * FROM ${links}) UNION ALL (SELECT * FROM ${links} EXCEPT ALL SELECT * FROM current)) AS changed`, values: [[from, to]] })).rows[0].changed;
        if (changed) throw new StorageError('version-changed', 'Linked child references changed after saver preflight.');
        await each(async row => {
          if (!row.snapshot) return;
          const snapshot: unknown = deserialize(row.snapshot);
          const id = failureProperty(snapshot, 'Id');
          if (typeof id !== 'string') throw new TypeError('A linked parent snapshot requires a native identity.');
          const current = (await db.rows('BaseItems', { where: { Id: id }, limit: 1 }))[0];
          if (!current || !isDeepStrictEqual(current, snapshot)) throw new StorageError('version-changed', 'A linked parent changed after saver preflight.');
        });
        const targets = `SELECT ${sql.guidKey('"ParentId"')} FROM ${links} WHERE "ChildType"=0 AND ${sql.guidKey('"ChildId"')}=$2`;
        const applyReroute = async () => {
          await db.client.query(`UPDATE ${table} SET "ChildId"=$3 WHERE "ChildType"=0 AND ${sql.guidKey('"ChildId"')}=$1 AND ${sql.guidKey('"ParentId"')} NOT IN (${targets})`, [from, to, nativeTextBytes(toId)]);
          await db.client.query(`DELETE FROM ${table} WHERE "ChildType"=0 AND ${sql.guidKey('"ChildId"')}=$1 AND ${sql.guidKey('"ParentId"')} IN (${targets})`, [from, to]);
        };
        if (typeof (db as { transaction?: unknown }).transaction === 'function' && !(db as { inTransaction?: boolean }).inTransaction) {
          await (db as { transaction<R>(op: () => Promise<R>): Promise<R> }).transaction(applyReroute);
        } else {
          await applyReroute();
        }
        await each(async row => {
          if (!row.writable) return;
          await this.itemCreation.withItem(decodeNativeTextBytes(row.ParentId, 'runtime'), async parent => {
            if (!parent?.IsFolder) return;
            const loaded = await this.loadContext(parent.Id, { draft: parent, includeChildren: false });
            const linked = this.itemCreation.linkedChildren;
            let linkOp: ReturnType<NonNullable<ReferenceLinks['admitHandleOperation']>> | undefined;
            try {
              if (!row.snapshot || !isDeepStrictEqual(loaded.snapshot, deserialize(row.snapshot))) {
                throw new StorageError('version-changed', 'A linked parent changed before its saver lifecycle.');
              }
              // The native saver sees the live folder's existing order and link
              // types, including both slots when the target was already cached.
              const handle = parent.LinkedChildren;
              linkOp = linked.admitHandleOperation?.(handle);
              for await (const page of linked.pages(handle)) {
                for (const link of page) {
                  if (sameId(link.ItemId, fromId)) await linked.recordResolution(handle, link.Ordinal, toId);
                }
              }
              await this.updates.runMetadataSavers(loaded, ItemUpdateType.MetadataEdit);
            } finally {
              try { await linkOp?.release(); } finally { await loaded.dispose(); }
            }
          });
        });
      } catch (error) {
        failed = true; primaryError = error; throw error;
      } finally {
        try { await db.client.query(`DROP TABLE IF EXISTS ${parents},${links}`); }
        catch (cleanupError) {
          db.discardConnection?.(undefined);
          if (!failed) throw cleanupError;
          const detail = failureProperty(primaryError, 'message');
          const wrapped: AggregateError & Partial<Record<'code' | 'status' | 'statusCode', unknown>> =
            new AggregateError([primaryError, cleanupError], detail == null ? 'Linked reference cleanup failed.' : String(detail), { cause: primaryError });
          for (const key of ['code', 'status', 'statusCode'] as const) {
            if (primaryError != null && Object.hasOwn(primaryError, key)) wrapped[key] = failureProperty(primaryError, key);
          }
          throw wrapped;
        }
      }
    });
  }
}
