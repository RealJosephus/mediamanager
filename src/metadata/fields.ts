/** Ordinals are persisted in BaseItemMetadataFields. Unknown values stay numeric on the wire. */
export const metadataFields = Object.freeze([
  'Cast', 'Genres', 'ProductionLocations', 'Studios', 'Tags', 'Name', 'Overview', 'Runtime', 'OfficialRating',
]);

export function metadataFieldName(id: number) {
  return metadataFields[id] ?? id;
}

// BaseItemMetadataFields stores an open Int32 enum. Keep Jellyfin's ordinals
// and wire representation intact. The EM range carries additional Emby locks
// through native SQLite exchange and numeric LockedFields in local XML.
export const linkedFieldIds: Readonly<Record<string, number>> = Object.freeze({
  OriginalTitle: 0x454d0001,
  SortName: 0x454d0002,
  CommunityRating: 0x454d0003,
  CriticRating: 0x454d0004,
  Tagline: 0x454d0005,
  PremiereDate: 0x454d0006,
  ProductionYear: 0x454d0007,
});
const linkedFieldNames = new Map(Object.entries(linkedFieldIds).map(([field, id]) => [id, field]));

export function linkedFieldName(field: string | number) {
  return typeof field === 'number' ? linkedFieldNames.get(field) ?? metadataFieldName(field) : field;
}

export function nativeFieldValue(field: string | number) {
  return typeof field === 'string' && Object.hasOwn(linkedFieldIds, field) ? linkedFieldIds[field]! : field;
}
