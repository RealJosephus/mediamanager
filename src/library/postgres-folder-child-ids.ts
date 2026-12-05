import { randomUUID } from 'node:crypto';
import { quoteIdentifier as q } from '../database/model.js';
import type { ItemQuerySql } from '../database/postgres-item-query-contracts.js';
import { observeFolderChildIdsInvalidation } from './folder-cache.js';
import { setNativeItemResource, attachNativeItemResourceGraph } from './native-item-entity.js';
import type { CohortLinkStore } from './native-item-cohort.js';
import type { PostgresLinkedChildrenStore } from './postgres-linked-children.js';

type FolderChildIdsItem = { readonly Type: string };
type CapturedChildId = { Id: Buffer; Ordinal: bigint };
type FolderChildIdsOptions = {
  linkedChildren: Pick<CohortLinkStore, 'admitScope' | 'schemaName' | 'resourceGraph'>
    & Pick<PostgresLinkedChildrenStore, 'queueOwnedRelease'>;
  item: FolderChildIdsItem;
  plan: ItemQuerySql;
  isCurrent(): boolean;
};
interface FolderChildIdsSource {
  plan(): ItemQuerySql;
  empty(): Promise<boolean>;
  page(after: bigint): Promise<CapturedChildId[]>;
  retain(): { release(): Promise<void> | undefined };
  release(): Promise<void>;
}

const caches = new WeakMap<FolderChildIdsItem, FolderChildIdsSource>(), resourceKey = Symbol('Folder child IDs');
export const hasPostgresFolderChildIds = (item: FolderChildIdsItem) => ['AggregateFolder', 'UserRootFolder'].includes(item.Type);
export const postgresFolderChildIds = (item: FolderChildIdsItem) => caches.get(item) ?? null;

/** The ID list survives releasing Children. It records the original identities,
 * never the mutable identity projection of a later restored child cohort. */
export async function capturePostgresFolderChildIds({ linkedChildren, item, plan, isCurrent }: FolderChildIdsOptions) {
  const scope = linkedChildren.admitScope(), id = randomUUID(), table = `${q(linkedChildren.schemaName)}.folder_child_ids`;
  let references = 1, released = false;
  try {
    const offset = plan.values.length;
    await scope.run(session => session.client.query({ text: `INSERT INTO ${table}(scope_id,"Ordinal","Id")
      SELECT $${offset + 1},source."Ordinal",source."Id" FROM (${plan.text}) source ORDER BY source."Ordinal"`,
    values: [...plan.values, id] }));
  } catch (error) { scope.release(); throw error; }
  const source: FolderChildIdsSource = Object.freeze({
    plan: () => Object.freeze({ text: `SELECT "Ordinal","Id" FROM ${table} WHERE scope_id=$1`, values: Object.freeze([id]) }),
    empty: () => scope.run(async session => !(await session.client.query<{ present: boolean }>(`SELECT EXISTS(SELECT 1 FROM ${table} WHERE scope_id=$1) AS present`, [id])).rows[0].present),
    page: (after: bigint) => scope.run(async session => (await session.client.query<CapturedChildId>(`SELECT "Ordinal","Id" FROM ${table}
      WHERE scope_id=$1 AND "Ordinal">$2 ORDER BY "Ordinal" LIMIT 128`, [id, after])).rows),
    retain() {
      if (released) throw new Error('The Folder child ID cache has been released.');
      references++;
      let returned = false;
      return Object.freeze({ release() { if (returned) return; returned = true; return source.release(); } });
    },
    async release() {
      if (released || --references) return;
      released = true;
      try { await scope.run(session => session.client.query(`DELETE FROM ${table} WHERE scope_id=$1`, [id])); }
      finally { scope.release(); }
    },
  });
  let subscription: ReturnType<typeof observeFolderChildIdsInvalidation> | undefined;
  let binding: ReturnType<typeof setNativeItemResource> | undefined;
  try {
    if (!isCurrent()) return source;
    const graph = linkedChildren.resourceGraph;
    if (!graph) throw new TypeError('Folder child IDs require the initialized relation resource graph.');
    attachNativeItemResourceGraph(item, graph);
    const observation = subscription = observeFolderChildIdsInvalidation(item, () => binding?.unbind());
    binding = setNativeItemResource(item, resourceKey, { retain() {
      const held = source.retain();
      return { release: () => linkedChildren.queueOwnedRelease(() => held.release()) };
    }, detached() {
      if (caches.get(item) === source) caches.delete(item);
      observation.release();
    } });
    await binding.ready;
    if (!isCurrent()) { binding.unbind(); return source; }
    caches.set(item, source);
    return source;
  } catch (error) {
    binding?.unbind(); subscription?.release(); await source.release(); throw error;
  }
}
