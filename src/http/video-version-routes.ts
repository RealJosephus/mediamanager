import { HttpResult, commaGuidValues, guidValue, httpError, noContent, notFound } from './binding.js';
import { reviewedMediaWrite, type MediaRevisionEditor } from './reviewed-media-write.js';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
import { nativeTextBytes } from '../database/native-text.js';
import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { visitPostgresItemPlanPages } from '../database/postgres-item-query.js';
import { setPrimaryVersion, updateLiveItemRepository } from '../library/live-item-repository.js';
import type { LiveRepositoryLoader, LiveRepositoryOwner, LiveRepositoryUpdates } from '../library/live-item-repository.js';
import type { LibraryMetadataContext } from '../library/metadata-context.js';
import { nativeItemDescriptor, nativeItemTypes } from '../library/native-item-entity.js';
import type { NativeItemEntity } from '../library/native-item-entity-contracts.js';
import { VIDEO_TYPES, idKey, nonemptyId, sameId } from '../library/records.js';
import type { MetadataExistingImageRow } from '../metadata/images.js';
import type { MetadataPathScope } from '../metadata/loaded-context.js';
import { ItemUpdateType } from '../metadata/save-manager.js';
import { resolvePostgresSearchCollation } from '../library/postgres-search-provider.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { QueryValues } from './binding.js';
import type { RouteAuthentication, RouteContext, RouteParameters, RouteRegistrar } from './route-contracts.js';

const videoTypes = nativeItemTypes.filter(type => nativeItemDescriptor(type).family === 'video').map(nativeTextBytes);

interface VersionItem extends NativeItemEntity {
  DefaultVideoStreamIndex?: number | null;
  VideoType?: string | number | null;
  Video3DFormat?: unknown;
}
type AlternateVersionLink = NonNullable<VersionItem['LinkedAlternateVersions']>[number];

function versionLinks(item: VersionItem) {
  const links = item.LinkedAlternateVersions;
  if (links == null) throw new TypeError('The video must have initialized alternate versions.');
  return links;
}
function versionLinkId(link: AlternateVersionLink) {
  if (link == null) throw new TypeError(`Cannot read properties of ${link} (reading 'ItemId')`);
  return idKey(link.ItemId);
}

type AlternatePageVisitor = Parameters<typeof visitPostgresItemPlanPages>[3];
function videoQueries(db: PostgresDatabase, culture: string) {
  const table = (name: string) => q(db.schemaName) + '.' + q(name);
  const itemsTable = table('BaseItems'), linksTable = table('LinkedChildren'), streamsTable = table('MediaStreamInfos');
  const sql = nativeTextSql(db.schemaName);
  return {
    async primary(items: readonly VersionItem[]) {
      const values = [items.map(item => idKey(item.Id)), items.map(item => item.DefaultVideoStreamIndex),
        items.map(item => item.VideoType === 'VideoFile' && item.Video3DFormat == null), videoTypes];
      const rows = (await db.client.query<{ ordinality: unknown }>({ text: `WITH ranked AS (
        SELECT candidate.*, COALESCE(stream."Width", 0) AS width,
          (item."PrimaryVersionId" IS NULL AND EXISTS (
            SELECT 1 FROM ${linksTable} link
            JOIN ${itemsTable} child ON child."Id" = link."ChildId"
            WHERE link."ParentId" = item."Id"
              AND (link."ChildType" = 2 OR link."ChildType" = 3 AND child."Type" = ANY($4::bytea[]))
          )) AS existing_group
        FROM unnest($1::text[], $2::int[], $3::bool[]) WITH ORDINALITY AS candidate(key, stream_index, plain, ordinality)
        JOIN ${itemsTable} item ON ${sql.guidKey('item."Id"')} = candidate.key
        LEFT JOIN ${streamsTable} stream ON stream."ItemId" = item."Id" AND stream."StreamIndex" = candidate.stream_index
      ) SELECT ordinality FROM ranked
        ORDER BY existing_group DESC, CASE WHEN NOT existing_group THEN plain END DESC,
          CASE WHEN NOT existing_group THEN width END DESC, key, ordinality LIMIT 1`, values })).rows;
      return items[Number(rows[0]?.ordinality) - 1];
    },
    async visitAlternates(id: string, visit: AlternatePageVisitor) {
      const collation = await resolvePostgresSearchCollation(db, culture);
      const sortName = `replace(replace(${sql.projection('child."SortName"')}, chr(1) || '0', ''), chr(1) || '1', '')`;
      const plan = {
        text: `SELECT child."Id", 0 AS "TotalRecordCount" FROM ${linksTable} link
          JOIN ${itemsTable} child ON child."Id" = link."ChildId"
          WHERE ${sql.guidKey('link."ParentId"')} = $1 AND link."ChildType" = 3 AND child."Type" = ANY($2::bytea[])
          ORDER BY ${sortName} COLLATE ${q(collation.schema)}.${q(collation.name)} NULLS FIRST, link."SortOrder"`,
        values: [idKey(id), videoTypes], startIndex: 0,
      };
      return withCleanup(() => visitPostgresItemPlanPages(db, plan, {}, visit), [() => collation.release()],
        'Video alternate selection cleanup failed.');
    },
  };
}

interface VersionItemCreation extends LiveRepositoryOwner<VersionItem> {
  getItemById(id: string): Promise<VersionItem | null | undefined>;
}
interface VersionReferences { reroute(source: string, target: string): unknown }
interface VideoVersionRouteServices {
  metadataEditor?: MediaRevisionEditor;
  store?: { serializeWrites<Result>(operation: (database: PostgresDatabase) => Result | PromiseLike<Result>): Promise<Result> };
  library?: {
    getItemRecord(id: string, options?: { user?: RouteAuthentication['User'] }): Promise<{ Type: string }>;
    options: { localization?: { context?: { culture?: string } } };
  };
  itemCreation?: VersionItemCreation;
  metadataUpdates?: LiveRepositoryUpdates<VersionItem, LibraryMetadataContext, MetadataExistingImageRow[]>;
  loadContext?: LiveRepositoryLoader<VersionItem, MetadataPathScope, LibraryMetadataContext>;
  linkedChildReferences?: VersionReferences;
}
type LoadVersion = (id: string | null | undefined, visible?: boolean) => Promise<VersionItem | null>;
const bindMergeIds = (query: QueryValues) => commaGuidValues(query, 'ids');
const bindAlternateId = (_query: QueryValues, params: RouteParameters) => guidValue(params.itemId, 'itemId');

export function registerVideoVersionRoutes(add: RouteRegistrar,
  { store, library, itemCreation, metadataUpdates, metadataEditor, loadContext, linkedChildReferences }: VideoVersionRouteServices) {
  if (!library) return;
  const policy = 'RequiresElevation';
  const write = <Result>(context: Pick<RouteContext, 'auth'>,
    operation: (queries: ReturnType<typeof videoQueries>, load: LoadVersion, owners: {
      itemCreation: VersionItemCreation; references: VersionReferences; save(item: VersionItem): Promise<void>;
    }) => Result) => {
    if (!store || !itemCreation || !metadataUpdates || !loadContext || !linkedChildReferences) {
      throw httpError(503, 'Video version persistence is unavailable.');
    }
    const save = (item: VersionItem) => updateLiveItemRepository(item, { loadContext, itemCreation, updates: metadataUpdates,
      updateReason: ItemUpdateType.MetadataEdit, signal: undefined, includeChildren: false });
    return store.serializeWrites(async db => {
      const owners = new Map<string, { item: VersionItem; owner: ReturnType<VersionItemCreation['retainItem']> }>();
      const load: LoadVersion = async (id, visible = false) => {
        if (id == null || !nonemptyId(id)) throw httpError(400, "Guid can't be empty. (Parameter 'id')");
        if (visible) {
          try { if (!VIDEO_TYPES.has((await library.getItemRecord(id, { user: context.auth.User })).Type)) return null; }
          catch (error) { if (failureProperty(error, 'status') === 404) return null; throw error; }
        }
        const existing = owners.get(idKey(id));
        if (existing) return existing.item;
        const item = await itemCreation.getItemById(id);
        if (!item || !VIDEO_TYPES.has(item.Type)) return null;
        owners.set(idKey(id), { item, owner: itemCreation.retainItem(item) });
        return item;
      };
      const release = () => { for (const { owner } of owners.values()) owner.release(); };
      const culture = library.options.localization?.context?.culture ?? 'en-US';
      return withCleanup(() => operation(videoQueries(db, culture), load, { itemCreation, references: linkedChildReferences, save }),
        [release, () => itemCreation.linkedChildren.flushReleases()], 'Video version operation cleanup failed.');
    });
  };

  add('POST', '/Videos/MergeVersions', context => write(context, async (queries, load, { references, save }) => {
    const items = [];
    const seen = new Set();
    for (const id of context.queryInput) {
      const key = idKey(id);
      if (seen.has(key)) continue;
      seen.add(key);
      // Each tag is scoped to one item. Under the same writer lock, every
      // selected item must match a tag before we change any of the links.
      await reviewedMediaWrite(metadataEditor, context, id)?.check();
      const item = await load(id, true);
      if (item) items.push(item);
    }
    if (items.length < 2) return new HttpResult(400, 'Please supply at least two videos to merge.', { text: true });
    const primary = await queries.primary(items);
    if (!primary) return notFound();
    const links = [...versionLinks(primary)];
    const linked = new Set(links.map(versionLinkId));
    const append = (link: AlternateVersionLink) => {
      const id = versionLinkId(link);
      if (id && !linked.has(id)) { links.push(link); linked.add(id); }
    };
    // Native orders the secondary writes and reference updates by Guid.
    items.sort((left, right) => idKey(left.Id).localeCompare(idKey(right.Id), 'en-US'));
    for (const item of items) {
      if (sameId(item.Id, primary.Id)) continue;
      setPrimaryVersion(item, primary.Id);
      await save(item);
      await references.reroute(item.Id, primary.Id);
      append({ ItemId: item.Id, Type: 3 });
      for (const link of versionLinks(item)) append(link);
      if (versionLinks(item).length) {
        item.LinkedAlternateVersions = [];
        await save(item);
      }
    }
    primary.LinkedAlternateVersions = links;
    await save(primary);
    return noContent();
  }), { policy, bindQuery: bindMergeIds });

  const split = (context: RouteContext<unknown, ReturnType<typeof bindAlternateId>>) => write(context, async (queries, load, { itemCreation: creation, save }) => {
    await reviewedMediaWrite(metadataEditor, context, context.queryInput)?.check();
    let item = await load(context.queryInput, true);
    if (item && versionLinks(item).length === 0 && item.PrimaryVersionId != null) item = await load(item.PrimaryVersionId);
    if (!item) return notFound();
    await queries.visitAlternates(item.Id, async ({ rows }) => {
      for (const { Id } of rows) {
        await creation.withItem(Id, async alternate => {
          if (!alternate || !VIDEO_TYPES.has(alternate.Type)) return;
          setPrimaryVersion(alternate, null);
          alternate.LinkedAlternateVersions = [];
          await save(alternate);
        }, undefined);
      }
    });
    item.LinkedAlternateVersions = [];
    setPrimaryVersion(item, null);
    await save(item);
    return noContent();
  });
  add('DELETE', '/Videos/{itemId}/AlternateSources', split, { policy, bindQuery: bindAlternateId });
  add('POST', '/Videos/{itemId}/AlternateSources/Delete', split, { policy, bindQuery: bindAlternateId });
}
