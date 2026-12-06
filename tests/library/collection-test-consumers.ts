import { publishNativeItemLinks } from '../../src/library/native-item-entity.js';
import assert from 'node:assert/strict';
import type { NativeItemEntity } from '../../src/library/native-item-entity-contracts.js';
import type { CollectionEventItems } from '../../src/library/collection-event-items.js';
import type { PostgresLinkedChildrenStore } from '../../src/library/postgres-linked-children.js';
import { EMPTY_NATIVE_LINKS, isLinkedChildrenHandle } from '../../src/library/postgres-linked-children.js';
import { idKey } from '../../src/library/records.js';

type InputLink = Parameters<Awaited<ReturnType<PostgresLinkedChildrenStore['createWriter']>>['append']>[0];
type LinkedChildRow = Awaited<ReturnType<PostgresLinkedChildrenStore['page']>>[number];

/** Finite fixture projection; production consumers retain only one page. */
export async function readTestLinks(item: NativeItemEntity | null): Promise<LinkedChildRow[] | null> {
  const links = item!.LinkedChildren;
  if (links === null) return null;
  if (links === EMPTY_NATIVE_LINKS) return [];
  assert.ok(isLinkedChildrenHandle(links));
  const result: LinkedChildRow[] = [];
  for await (const page of links.pages()) result.push(...page);
  return result;
}
export async function readTestLinkIds(item: NativeItemEntity) {
  return (await readTestLinks(item))!.map(link => idKey(link.ItemId));
}
export async function assignTestLinks(runtime: { linkedChildren: PostgresLinkedChildrenStore }, item: NativeItemEntity, links: readonly InputLink[] | null) {
  if (links === null) { item.LinkedChildren = null; return; }
  await runtime.linkedChildren.withSession(async (session) => {
    const writer = await runtime.linkedChildren.createWriter({ session, parentId: item.Id });
    try {
      for (const link of links) await writer.append(link!);
      publishNativeItemLinks(item, await writer.finish());
    } catch (error) { await writer.abort(); throw error; }
    await runtime.linkedChildren.flushReleases({ session });
  });
}
export function captureTestEvent(items: Pick<CollectionEventItems, 'retain'>) {
  const retained = items.retain();
  return (async () => {
    const result: string[] = [];
    try {
      for await (const page of retained.pages()) result.push(...page.entries.map((row) => idKey(row.Item.Id)));
      return result;
    } finally { await retained.release(); }
  })();
}
