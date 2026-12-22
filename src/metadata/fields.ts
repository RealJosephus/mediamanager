/** Ordinals are persisted in BaseItemMetadataFields. Unknown values stay numeric on the wire. */
export const metadataFields = Object.freeze([
  'Cast', 'Genres', 'ProductionLocations', 'Studios', 'Tags', 'Name', 'Overview', 'Runtime', 'OfficialRating',
]);

export function metadataFieldName(id: number) {
  return metadataFields[id] ?? id;
}
