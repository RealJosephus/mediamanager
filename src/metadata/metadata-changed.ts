import { ItemUpdateType } from './save-manager.js';

interface RatedItem { InheritedParentalRatingValue?: number | null; InheritedParentalRatingSubValue?: number | null }
export interface ParentalRating { score?: number | null; subScore?: number | null }

export function onMetadataChanged(item: RatedItem, rating?: ParentalRating | null) {
  let updateType = ItemUpdateType.None;
  if (rating != null) {
    for (const [field, value] of [['InheritedParentalRatingValue', rating.score], ['InheritedParentalRatingSubValue', rating.subScore]] as const) {
      if ((item[field] ?? null) !== (value ?? null)) {
        item[field] = value ?? null;
        updateType |= ItemUpdateType.MetadataImport;
      }
    }
  } else if (item.InheritedParentalRatingValue != null) {
    item.InheritedParentalRatingValue = null;
    item.InheritedParentalRatingSubValue = null;
    updateType |= ItemUpdateType.MetadataImport;
  }
  return updateType;
}
