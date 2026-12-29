import { randomUUID } from 'node:crypto';
import { deserialize, serialize } from 'node:v8';
import { withCleanup } from '../core/operation-failure.js';
import { quoteIdentifier } from '../database/model.js';
import type { UserDataQueryDatabase } from './postgres-user-data-mutation.js';
import type { UserDataItem } from './user-data-contracts.js';

type Visit = (items: readonly UserDataItem[]) => Promise<void>;
export type ClaimAlternates = (keys: readonly string[]) => Promise<ReadonlySet<string>>;

// Keep only the user-data contract, never a library state, linked-child handle
// or lazy loader. The binary snapshots live on this connection for one action.
function snapshot(item: UserDataItem, includeSeries = true): UserDataItem {
  const { Id, OwnerId, ParentId, Type, IsFolder, ExtraType, RunTimeTicks, SupportsPlayedStatus,
    SupportsPositionTicksResume, SourceType, ExternalId, IsSeries, EpisodeTitle, Name, ParentIndexNumber,
    IndexNumber, Album, AlbumArtists, ProviderIds, SeriesId, PrimaryVersionId } = item;
  return { Id, OwnerId, ParentId, Type, IsFolder, ExtraType, RunTimeTicks, SupportsPlayedStatus,
    SupportsPositionTicksResume, SourceType, ExternalId, IsSeries, EpisodeTitle, Name, ParentIndexNumber,
    IndexNumber, Album, AlbumArtists: AlbumArtists && [...AlbumArtists], SeriesId, PrimaryVersionId,
    ProviderIds: ProviderIds instanceof Map ? Object.fromEntries(ProviderIds) : ProviderIds && { ...ProviderIds },
    ...includeSeries && Object.hasOwn(item, 'Series') && item.Series && { Series: snapshot(item.Series, false) } };
}

/** Fully validate the native child selection before the first save. Preserve
 * repeated direct occurrences, but propagate to an alternate just once and
 * never before its own direct occurrence in a later batch. */
export async function visitPlayedFolder(db: UserDataQueryDatabase, select: (visit: Visit) => Promise<void>,
  save: (items: readonly UserDataItem[], claim: ClaimAlternates) => Promise<void>, isCurrentViewer?: () => boolean) {
  if (isCurrentViewer && !isCurrentViewer()) return;
  const suffix = randomUUID().replaceAll('-', '');
  const children = quoteIdentifier('mm_played_children_' + suffix);
  const claimed = quoteIdentifier('mm_played_versions_' + suffix);
  const query = (text: string, values: unknown[] = []) => db.client.query(text, values);
  await withCleanup(async () => {
    await query(`CREATE TEMP TABLE ${children} (ordinal bigint PRIMARY KEY, id text COLLATE "C", item bytea NOT NULL)`);
    await query(`CREATE TEMP TABLE ${claimed} (id text COLLATE "C" PRIMARY KEY)`);
    let count = 0;
    await select(async page => {
      for (let start = 0; start < page.length; start += 128) {
        if (isCurrentViewer && !isCurrentViewer()) return;
        const batch = page.slice(start, start + 128);
        await query(`INSERT INTO ${children} SELECT $1::bigint + seq, id, item
          FROM unnest($2::text[], $3::bytea[]) WITH ORDINALITY AS input(id, item, seq)`,
          [count, batch.map(row => row.Id.replaceAll('-', '').toLowerCase()), batch.map(row => serialize(snapshot(row)))]);
        count += batch.length;
      }
    });
    if (isCurrentViewer && !isCurrentViewer()) return;
    await query(`INSERT INTO ${claimed} SELECT DISTINCT id FROM ${children}`);
    const claim: ClaimAlternates = async keys => {
      if (!keys.length) return new Set<string>();
      const { rows } = await db.client.query<{ id: string }>(`INSERT INTO ${claimed}
        SELECT unnest($1::text[]) ON CONFLICT DO NOTHING RETURNING id`, [keys]);
      return new Set(rows.map(row => row.id));
    };
    for (let after = 0; after < count;) {
      if (isCurrentViewer && !isCurrentViewer()) return;
      const { rows } = await db.client.query<{ item: Buffer }>(
        `SELECT item FROM ${children} WHERE ordinal > $1 ORDER BY ordinal LIMIT 128`, [after]);
      if (!rows.length) throw new Error('Incomplete played folder selection.');
      await save(rows.map(row => deserialize(row.item) as UserDataItem), claim);
      after += rows.length;
    }
  }, [() => query(`DROP TABLE IF EXISTS pg_temp.${children}, pg_temp.${claimed}`)], 'Played folder cleanup failed.');
}
