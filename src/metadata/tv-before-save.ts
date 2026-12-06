import { EMPTY_ID, nonemptyId, sameId } from '../library/records.js';
import { ItemUpdateType } from './save-manager.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';

interface TvMetadataFields {
  Name?: string | null;
  SeriesName?: string | null;
  SeasonName?: string | null;
  SeriesPresentationUniqueKey?: string | null;
  SeriesId?: string | null;
  SeasonId?: string | null;
  IndexNumberEnd?: number | null;
}
interface TvMetadataItem extends TvMetadataFields {
  Type?: string | null;
  IndexNumber?: number | null;
  ParentIndexNumber?: number | null;
  IsLocked?: boolean;
  LockedFields?: readonly (string | number)[] | null;
}
interface TvMetadataParent { Type?: string | null; Id?: string | null; Name?: string | null; PresentationUniqueKey?: string | null }
interface TvMetadataContext<Item extends TvMetadataItem> {
  parents?: readonly TvMetadataParent[];
  resolveSeries?(item: Item): TvMetadataParent | null | undefined;
  resolveSeason?(item: Item): TvMetadataParent | null | undefined;
  libraryOptions?: { SeasonZeroDisplayName?: string | null };
}

export function beforeSaveTvMetadata<Item extends TvMetadataItem>(item: Item,
  { parents = [], resolveSeries, resolveSeason, libraryOptions = {} }: TvMetadataContext<Item>) {
  if (item.Type !== 'Episode' && item.Type !== 'Season') return ItemUpdateType.None;
  let updateType = ItemUpdateType.None;
  const fields: TvMetadataFields = item;
  const set = <Key extends keyof TvMetadataFields>(key: Key, value: TvMetadataFields[Key], reason: number = ItemUpdateType.MetadataImport) => {
    const same = key.endsWith('Id') ? sameId(fields[key] ?? EMPTY_ID, value) : (fields[key] ?? null) === (value ?? null);
    if (!same) { fields[key] = value; updateType |= reason; }
  };
  if (item.Type === 'Season') {
    const specialName = Object.hasOwn(libraryOptions, 'SeasonZeroDisplayName') ? libraryOptions.SeasonZeroDisplayName : 'Specials';
    if (item.IndexNumber === 0 && !item.IsLocked && !(item.LockedFields ?? []).includes('Name')
      && !ordinalIgnoreCaseEquals(item.Name, specialName)) {
      set('Name', specialName, ItemUpdateType.MetadataEdit);
    }
    const series = resolveSeries?.(item);
    set('SeriesName', series ? series.Name : item.SeriesName);
    set('SeriesPresentationUniqueKey', series?.PresentationUniqueKey ?? null);
    set('SeriesId', parents.find(parent => parent.Type === 'Series')?.Id ?? EMPTY_ID);
  } else {
    if (item.IndexNumberEnd != null && (item.IndexNumber == null || item.IndexNumberEnd < item.IndexNumber)) {
      set('IndexNumberEnd', null);
    }
    const series = resolveSeries?.(item), season = resolveSeason?.(item);
    set('SeriesName', series ? series.Name : item.SeriesName);
    set('SeasonName', season ? season.Name : item.ParentIndexNumber == null ? 'Season Unknown' : `Season ${item.ParentIndexNumber}`);
    set('SeriesId', parents.find(parent => parent.Type === 'Series')?.Id ?? EMPTY_ID);
    let physicalSeason: TvMetadataParent | null | undefined = parents.find(parent => parent.Type === 'Season');
    if (!physicalSeason && item.ParentIndexNumber != null) {
      const currentSeries = resolveSeries?.(item);
      physicalSeason = currentSeries && resolveSeason?.({ ...item, SeasonId: EMPTY_ID });
    }
    set('SeasonId', physicalSeason?.Id ?? EMPTY_ID);
    // The native getter runs again after SeriesId has been corrected.
    set('SeriesPresentationUniqueKey', resolveSeries?.(item)?.PresentationUniqueKey ?? null);
  }
  // Native Guid properties hydrate null database columns as Guid.Empty.
  if (!nonemptyId(item.SeriesId)) item.SeriesId = EMPTY_ID;
  if (item.Type === 'Episode' && !nonemptyId(item.SeasonId)) item.SeasonId = EMPTY_ID;
  return updateType;
}
