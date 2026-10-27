export interface FilterFixture {
  schemaVersion: number;
  userId: string;
  rootId: string;
  items: FilterItem[];
  links?: FilterLink[];
  itemValues?: FilterValue[];
  itemValueLinks?: FilterValueLink[];
  cases: FilterCase[];
  configurations?: Array<Record<string, unknown>>;
  userData?: Array<Record<string, unknown> & {
    itemKey: string; customDataKey?: string; isFavorite?: boolean; played?: boolean;
    lastPlayedDate?: string | null; positionTicks?: number | string; playCount?: number;
  }>;
  warmUserViews?: { configuration?: Record<string, unknown>; policy?: Record<string, unknown> };
  people?: FilterPerson[];
  peopleLinks?: FilterPersonLink[];
  images?: FilterImage[];
  mediaStreams?: FilterStream[];
  timerDocuments?: Record<string, unknown>;
  description?: string;
  yearListMutableViewKeys?: Array<string>;
}

export interface FilterItem {
  key: string;
  id: string;
  name: null | string;
  type: string;
  parentId?: null | string;
  topParentId?: null | string;
  nativeExisting?: boolean;
  nativeManaged?: boolean;
  pathKind?: string;
  data?: Record<string, unknown>;
  cleanName?: null | string;
  sortName?: null | string;
  mediaType?: string;
  ownerId?: string;
  presentationUniqueKey?: null | string;
  primaryVersionId?: null | string;
  extraType?: number;
  ancestorIds?: Array<string>;
  width?: number;
  height?: number;
  isFolder?: boolean;
  productionYear?: null | number;
  officialRating?: null | string;
  inheritedParentalRatingValue?: null | number;
  tagsText?: null | string;
  runTimeTicks?: null | string;
  communityRating?: null | number;
  criticRating?: null | number;
  premiereDate?: null | string;
  dateCreated?: string;
  indexNumber?: null | number;
  parentIndexNumber?: null | number;
  album?: null | string;
  genresText?: string;
  startDate?: null | string;
  endDate?: null | string;
  isVirtualItem?: boolean;
  seriesId?: null | string;
  seasonId?: null | string;
  seriesName?: null | string;
  seriesPresentationUniqueKey?: null | string;
  metadataFolder?: null | string;
  dateLastRefreshed?: string;
  path?: null | string;
  dateLastSaved?: string;
  existingNative?: boolean;
  isNews?: boolean;
  isMovie?: boolean;
  isSeries?: boolean;
  isSports?: boolean;
  channelId?: string;
  externalId?: null | string;
  externalSeriesId?: string;
  isRepeat?: boolean;
  episodeTitle?: string;
  fileName?: string;
  inheritedParentalRatingSubValue?: null | number;
  customRating?: string;
  preferredMetadataCountryCode?: string;
  artists?: Array<string> | null;
  albumArtists?: Array<string> | null;
  studios?: Array<string>;
  totalBitrate?: number;
  dateLastMediaAdded?: null | string;
  streams?: FilterStream[];
  studiosText?: string;
  overview?: string;
  dataText?: string;
}

export interface FilterCase {
  name: string;
  query: string;
  scope?: Array<string>;
  omitParentId?: boolean;
  auth?: string;
  endpoints?: Array<string>;
  assertOrder?: boolean;
  omitSortBy?: boolean;
  parentKey?: string;
  omitIds?: boolean;
  recursive?: boolean | null;
  expectedStatus?: number;
  omitScope?: boolean;
  expectRuntimeError?: boolean;
  sortBy?: string;
  policy?: Record<string, unknown>;
  detailKey?: string;
  fields?: string;
  configuration?: Record<string, unknown>;
  action?: string;
  itemType?: string;
  serverConfiguration?: Record<string, unknown>;
  introItemId?: string;
  bindingError?: boolean;
  expectedRuntimeError?: string;
  introUserId?: string;
  enableUserData?: boolean;
  seriesId?: string;
  channelId?: string;
  method?: string;
  body?: Record<string, unknown>;
  programId?: string;
  namedRoute?: string;
  itemName?: string;
  bindingLabel?: string;
  mode?: string;
  studioName?: string;
  suggestionUserId?: string;
  baseline?: string;
  window?: boolean;
  themeRoute?: string;
  themeItemId?: string;
  sortKey?: string;
  sortConfig?: string;
  empty?: boolean;
  actor?: string;
  expectAbsentYears?: Array<number>;
  expectEmpty?: boolean;
  expectPresentYears?: Array<number>;
  randomWindow?: boolean;
  parallelRequests?: number;
  parallelQueries?: string[];
  detailExpectedStatus?: number;
}

interface FilterLink {
  parentId: string;
  sortOrder: number;
  childId: string;
  childType: number;
}

interface FilterPerson {
  key: string;
  id: string;
  name: string;
  personType: null | string;
}

interface FilterValue {
  key: string;
  id: string;
  type: number | string;
  value: string;
  cleanValue?: string;
}

interface FilterValueLink {
  itemKey: string;
  valueKey: string;
}

interface FilterImage {
  id: string;
  itemKey: string;
  imageType: number;
  dateModified?: string;
  width?: number;
  height?: number;
  blurHash?: string;
  path?: string;
}

export interface FilterStream {
  itemKey?: string;
  index?: number;
  streamType?: string | number;
  language?: null | string;
  type?: string | number;
  width?: number;
  itemId?: string;
}

interface FilterPersonLink {
  itemKey: string;
  personKey: string;
  role: string;
  listOrder?: number;
  sortOrder?: number | null;
}

/** Preserve additional per-family fields and type empty collections by their fixture contract. */
export type RecordedFilterFixture<Source> = Omit<FilterFixture, keyof Source> & Omit<Source, keyof FilterFixture> & {
  [Key in keyof Source & keyof FilterFixture]-?: NonNullable<FilterFixture[Key]> extends readonly (infer Member)[]
    ? Source[Key] extends readonly (infer Extra)[] ? (Member & ([Extra] extends [never] ? object : Extra))[] : Source[Key]
    : Source[Key];
};

/** Fields read from the designated Jellyfin item-query responses. */
export interface FilterResponseItem {
  Id: string;
  Name?: string | null;
  SortName?: string | null;
  Type?: string | null;
  ParentId?: string | null;
  ProductionYear?: number | null;
  Width?: number | null;
  Height?: number | null;
}

export function nativeFilterType(types: Readonly<Record<string, string | undefined>>, type: string): string {
  const name = Object.hasOwn(types, type) ? types[type] : undefined;
  if (!name) throw new RangeError('Unknown native filter fixture item type: ' + type);
  return name;
}
