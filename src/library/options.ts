import path from 'node:path';
import { readXml } from '../core/xml.js';
import { resumeFields, type ResumeOptions } from '../core/resume-options.js';
import { libraryError, idKey } from './records.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { LibraryOptionsStore } from './library-options-store.js';
import type { XmlNode } from '../core/xml.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { LibraryOptionsStoreOptions } from './library-options-store.js';

const booleanFields = ['Enabled', 'EnablePhotos', 'EnableRealtimeMonitor', 'EnableLUFSScan', 'EnableChapterImageExtraction', 'ExtractChapterImagesDuringLibraryScan', 'EnableTrickplayImageExtraction', 'ExtractTrickplayImagesDuringLibraryScan', 'SaveLocalMetadata', 'EnableInternetProviders', 'EnableAutomaticSeriesGrouping', 'EnableEmbeddedTitles', 'EnableEmbeddedExtrasTitles', 'EnableEmbeddedEpisodeInfos', 'SkipSubtitlesIfEmbeddedSubtitlesPresent', 'SkipSubtitlesIfAudioTrackMatches', 'RequirePerfectSubtitleMatch', 'SaveSubtitlesWithMedia', 'SaveLyricsWithMedia', 'SaveTrickplayWithMedia', 'PreferNonstandardArtistsTag', 'UseCustomTagDelimiters', 'AutomaticallyAddToCollection'] as const;
export const libraryOptionArrayFields = ['MetadataSavers', 'DisabledLocalMetadataReaders', 'LocalMetadataReaderOrder', 'DisabledSubtitleFetchers', 'SubtitleFetcherOrder', 'DisabledMediaSegmentProviders', 'MediaSegmentProviderOrder', 'SubtitleDownloadLanguages', 'DisabledLyricFetchers', 'LyricFetcherOrder', 'CustomTagDelimiters', 'DelimiterWhitelist'] as const;
export const libraryTypeArrayFields = ['MetadataFetchers', 'MetadataFetcherOrder', 'ImageFetchers', 'ImageFetcherOrder', 'SimilarItemProviders', 'SimilarItemProviderOrder'] as const;
const imageTypes = ['Primary', 'Art', 'Backdrop', 'Banner', 'Logo', 'Thumb', 'Disc', 'Box', 'Screenshot', 'Menu', 'Chapter', 'BoxRear', 'Profile'];
const embeddedSubtitles = ['AllowAll', 'AllowText', 'AllowImage', 'AllowNone'];
const schemaInstance = 'http://www.w3.org/2001/XMLSchema-instance';
type BooleanField = typeof booleanFields[number];
type ArrayField = typeof libraryOptionArrayFields[number];
type TypeArrayField = typeof libraryTypeArrayFields[number];
export interface LibraryImageOption { Type: string | number; Limit: number; MinWidth: number }
export type LibraryItemTypeOptions = Record<TypeArrayField, (string | null)[]> & { Type: string | null; ImageOptions: (LibraryImageOption | null)[] };
type LibraryItemTypeOptionInput = {
  [Field in keyof LibraryItemTypeOptions]?: LibraryItemTypeOptions[Field] | null;
};
export interface LibraryMediaPath { Path: string | null }
export type NativeLibraryOptions = ResumeOptions & Record<BooleanField, boolean> & Record<ArrayField, (string | null)[] | null> & {
  ExcludeFromSearch?: boolean;
  AutomaticRefreshIntervalDays: number;
  PreferredMetadataLanguage: string | null;
  MetadataCountryCode: string | null;
  SeasonZeroDisplayName: string | null;
  AllowEmbeddedSubtitles: string | number;
  TypeOptions: (LibraryItemTypeOptions | null)[];
  PathInfos: (LibraryMediaPath | null)[];
};
export type LibraryOptions = Omit<Partial<NativeLibraryOptions>, 'PathInfos' | 'TypeOptions'> & {
  PathInfos?: NativeLibraryOptions['PathInfos'] | null;
  TypeOptions?: (LibraryItemTypeOptionInput | null)[] | null;
};
export type LibraryOptionsMap = Map<string, LibraryOptions> | Record<string, LibraryOptions | undefined>;
export interface VirtualPathOptions { programDataPath: string; dataPath?: string; metadataPath?: string }

export function defaultLibraryItemTypeOptions(): LibraryItemTypeOptions {
  return { Type: null, ImageOptions: [], MetadataFetchers: [], MetadataFetcherOrder: [], ImageFetchers: [], ImageFetcherOrder: [],
    SimilarItemProviders: [], SimilarItemProviderOrder: [] };
}

const fields = (node: XmlNode): Record<string, XmlNode | undefined> => Object.fromEntries(node.children.filter(child => !child.name.includes(':') && !child.namespaces.xmlns)
  .map(child => [child.name, child]).reverse());
const entries = (node: XmlNode, name: string) => node.children.filter(child => child.name === name && !child.namespaces.xmlns);
const nil = (node: XmlNode) => Object.entries(node.attributes).some(([name, value]) => name.endsWith(':nil')
  && node.namespaces['xmlns:' + name.split(':')[0]] === schemaInstance && ['true', '1'].includes(value?.trim() ?? ''));
function scalar(value: XmlNode): string;
function scalar(value?: XmlNode): string | undefined;
function scalar(value?: XmlNode): string | undefined {
  if (value == null) return value;
  if (!value.children.length) return value.text;
  throw new Error('A library options scalar contains invalid nested XML.');
}
const textArray = (value: XmlNode) => entries(value, 'string').map(node => nil(node) ? null : scalar(node));
const integer = (value?: XmlNode) => {
  const text = scalar(value)?.trim();
  if (!/^[+-]?\d+$/.test(text ?? '')) throw new Error('Invalid library options integer.');
  const result = Number(text);
  if (result < -2147483648 || result > 2147483647) throw new Error('Library options integer is outside Int32.');
  return result;
};

export function defaultLibraryOptions(): NativeLibraryOptions {
  const booleanDefaults = Object.fromEntries(booleanFields.map(name => [name, false])) as Record<BooleanField, boolean>;
  const arrayDefaults = Object.fromEntries(libraryOptionArrayFields.map(name => [name,
    ['MetadataSavers', 'LocalMetadataReaderOrder', 'SubtitleDownloadLanguages'].includes(name) ? null : []])) as Record<ArrayField, (string | null)[] | null>;
  const defaults: NativeLibraryOptions = { ...booleanDefaults, Enabled: true, EnablePhotos: true, EnableAutomaticSeriesGrouping: true,
    SkipSubtitlesIfAudioTrackMatches: true, RequirePerfectSubtitleMatch: true, SaveSubtitlesWithMedia: true, AutomaticRefreshIntervalDays: 0,
    PreferredMetadataLanguage: null, MetadataCountryCode: null, SeasonZeroDisplayName: 'Specials', AllowEmbeddedSubtitles: 'AllowAll',
    TypeOptions: [], PathInfos: [], ...arrayDefaults };
  defaults.CustomTagDelimiters = ['/', '|', ';', '\\'];
  return defaults;
}

export async function itemLibraryOptions<Item>(library: { getCollectionFolders(item: Item): readonly { Type?: string | null; Id?: string | null }[]
  | PromiseLike<readonly { Type?: string | null; Id?: string | null }[]>; options: { libraryOptions?: LibraryOptionsMap | null } }, item: Item) {
  const collection = (await library.getCollectionFolders(item)).find(folder => folder.Type === 'CollectionFolder');
  const configured = library.options.libraryOptions;
  const id = collection?.Id;
  return (configured instanceof Map ? configured.get(idKey(id)) ?? (id == null ? undefined : configured.get(id))
    : configured?.[idKey(id)] ?? configured?.[String(id)]) ?? defaultLibraryOptions();
}

export function createVirtualPathExpander(options: VirtualPathOptions) {
  function expand(value: string): string;
  function expand<Value>(value: Value): Value | string;
  function expand(value: unknown): unknown {
    const { programDataPath, dataPath = path.join(programDataPath, 'data'), metadataPath = path.join(programDataPath, 'metadata') } = options;
    return typeof value === 'string' ? value.replace(/%AppDataPath%/gi, () => dataPath).replace(/%MetadataPath%/gi, () => metadataPath) : value;
  }
  return expand;
}

// ApplicationHost.ReverseVirtualPath replaces all matching substrings in this
// order. It is independent of filesystem containment, which asset access checks.
export function createVirtualPathReverser(options: VirtualPathOptions) {
  const replace = (value: string, source: string, target: string) => {
    const key = ordinalIgnoreCaseKey(value), sourceKey = ordinalIgnoreCaseKey(source);
    let result = '', position = 0, next: number;
    while ((next = key.indexOf(sourceKey, position)) !== -1) {
      result += value.slice(position, next) + target;
      position = next + source.length;
    }
    return result + value.slice(position);
  };
  const paths = () => {
    const { programDataPath, dataPath = path.join(programDataPath, 'data'), metadataPath = path.join(programDataPath, 'metadata') } = options;
    if (!dataPath || !metadataPath) throw new TypeError('Native state paths must be nonempty.');
    return { dataPath, metadataPath };
  };
  paths();
  function reverse(value: string): string;
  function reverse<Value>(value: Value): Value | string;
  function reverse(value: unknown): unknown {
    const { dataPath, metadataPath } = paths();
    return typeof value === 'string' ? replace(replace(value, dataPath, '%AppDataPath%'), metadataPath, '%MetadataPath%') : value;
  }
  return reverse;
}

export function deserializeLibraryOptions(xml: string) {
  const invalidCharacter = (point: number) => point < 32 && ![9, 10, 13].includes(point) || point > 0x10ffff
    || point >= 0xd800 && point <= 0xdfff || [0xfffe, 0xffff].includes(point);
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u.test(xml)
    || [...xml.matchAll(/&#(x[\da-f]+|\d+);/giu)].some(match => invalidCharacter(match[1][0].toLowerCase() === 'x' ? parseInt(match[1].slice(1), 16) : Number(match[1])))) {
    throw new Error('Invalid library options XML character.');
  }
  const root = readXml(xml.replace(/\r\n?/gu, '\n'));
  if (root.name !== 'LibraryOptions' || root.namespaces.xmlns) throw new Error('Missing LibraryOptions root.');
  const value = fields(root);
  const result = defaultLibraryOptions();
  for (const name of [...booleanFields, 'ExcludeFromSearch'] as const) if (Object.hasOwn(value, name)) {
    const text = scalar(value[name])?.trim();
    if (text === undefined || !['true', 'false', '1', '0'].includes(text)) throw new Error(`Invalid library option Boolean ${name}.`);
    result[name] = ['true', '1'].includes(text);
  }
  for (const name of ['PreferredMetadataLanguage', 'MetadataCountryCode', 'SeasonZeroDisplayName'] as const) {
    const node = value[name];
    if (node) result[name] = scalar(node);
  }
  if (Object.hasOwn(value, 'AutomaticRefreshIntervalDays')) result.AutomaticRefreshIntervalDays = integer(value.AutomaticRefreshIntervalDays);
  for (const key of resumeFields) if (Object.hasOwn(value, key)) {
    const setting = integer(value[key]);
    if (setting >= 0 && (key === 'MinResumeDurationSeconds' || setting <= 100)) result[key] = setting;
  }
  for (const name of libraryOptionArrayFields) for (const node of entries(root, name)) if (!nil(node)) result[name] = textArray(node);
  if (Object.hasOwn(value, 'AllowEmbeddedSubtitles')) {
    const allow = scalar(value.AllowEmbeddedSubtitles)?.trim();
    if (allow === undefined || !embeddedSubtitles.includes(allow)) throw new Error('Invalid embedded subtitle option.');
    result.AllowEmbeddedSubtitles = allow;
  }
  for (const array of entries(root, 'PathInfos')) if (!nil(array)) result.PathInfos = entries(array, 'MediaPathInfo').map(node => {
    if (nil(node)) return null;
    const entry = fields(node); return { Path: entry.Path == null ? '' : scalar(entry.Path) };
  });
  for (const array of entries(root, 'TypeOptions')) if (!nil(array)) result.TypeOptions = entries(array, 'TypeOptions').map(node => {
    if (nil(node)) return null;
    const entry = fields(node);
    const type = defaultLibraryItemTypeOptions();
    type.Type = entry.Type == null ? null : scalar(entry.Type);
    for (const name of libraryTypeArrayFields) for (const array of entries(node, name)) if (!nil(array)) type[name] = textArray(array);
    for (const array of entries(node, 'ImageOptions')) if (!nil(array)) type.ImageOptions = entries(array, 'ImageOption').map(node => {
      if (nil(node)) return null;
      const image = fields(node);
      const name = image.Type == null ? 'Primary' : scalar(image.Type)?.trim();
      if (!imageTypes.includes(name)) throw new Error('Invalid library image type.');
      return { Type: name, Limit: image.Limit == null ? 1 : integer(image.Limit), MinWidth: image.MinWidth == null ? 0 : integer(image.MinWidth) };
    });
    return type;
  });
  return result;
}

export function parseLibraryOptions(xml: string, { expandPath = value => value }: { expandPath?: (path: string) => string } = {}) {
  const result = deserializeLibraryOptions(xml);
  // The native loader accesses each path entry after successful XML reading.
  // A nil entry is valid XML data but fails this subsequent load operation.
  for (const info of result.PathInfos) {
    if (info === null) throw new TypeError("Cannot read properties of null (reading 'Path')");
    if (info.Path != null && info.Path !== '') info.Path = expandPath(info.Path);
  }
  return result;
}

type LibraryOptionsLoadSettings = Partial<LibraryOptionsStoreOptions> & { optionsStore?: LibraryOptionsStore };

export function loadLibraryOptions(database: Pick<PostgresDatabase, 'rows'>,
  settings?: LibraryOptionsLoadSettings & { optionsStore?: undefined }): Promise<Map<string, LibraryOptions>>;
export function loadLibraryOptions(database: Pick<PostgresDatabase, 'rows'>,
  settings?: LibraryOptionsLoadSettings): Promise<LibraryOptionsMap>;
export async function loadLibraryOptions(database: Pick<PostgresDatabase, 'rows'>,
  { fileSystem, programDataPath, dataPath, metadataPath, onError = () => {}, optionsStore }: LibraryOptionsLoadSettings = {}) {
  const collections = await database.rows('BaseItems', {
    where: { Type: 'MediaBrowser.Controller.Entities.CollectionFolder' },
  });
  if (!collections.length) return optionsStore?.optionsById ?? new Map<string, LibraryOptions>();
  if (!programDataPath) throw libraryError(501, 'Loading native library options requires the isolated program data path.');
  // The persistent runtime owns this store. Standalone readers own and drain
  // their temporary store while keeping the returned live option objects.
  const owned = !optionsStore;
  optionsStore ??= new LibraryOptionsStore({ fileSystem, programDataPath, dataPath, metadataPath, onError });
  try {
    for (const collection of collections) {
      const collectionPath = optionsStore.expandPath(collection.Path);
      await optionsStore.bind(collection.Id, collectionPath);
    }
    return optionsStore.optionsById;
  } finally { if (owned) await optionsStore.close(); }
}
