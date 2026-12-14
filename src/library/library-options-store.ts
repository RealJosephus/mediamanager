import { EventEmitter } from 'node:events';
import path from 'node:path';
import { decodeNativeText } from '../core/native-text.js';
import { failureProperty } from '../core/operation-failure.js';
import { idKey, libraryError } from './records.js';
import { resumeFields, resumeOverrides } from '../core/resume-options.js';
import { createVirtualPathExpander, createVirtualPathReverser, defaultLibraryItemTypeOptions, defaultLibraryOptions,
  parseLibraryOptions, libraryTypeArrayFields, libraryOptionArrayFields } from './options.js';
import type { LibraryImageOption, LibraryMediaPath, LibraryOptions, LibraryOptionsMap, NativeLibraryOptions, VirtualPathOptions } from './options.js';
import type { StorageFileSystem } from '../storage/files.js';

export type LibraryDirectory = string | null | undefined;
type OptionsFileSystem = Pick<StorageFileSystem, 'resolve' | 'open' | 'readFile'>;
type OptionsEvents = { updated: [event: { LibraryPath: string; LibraryOptions: LibraryOptions }] };
export interface LibraryOptionsStoreOptions extends VirtualPathOptions {
  fileSystem?: OptionsFileSystem;
  optionsById?: LibraryOptionsMap;
  onError?(error: unknown): unknown;
}

const imageTypes = ['Primary', 'Art', 'Backdrop', 'Banner', 'Logo', 'Thumb', 'Disc', 'Box', 'Screenshot', 'Menu', 'Chapter', 'BoxRear', 'Profile'];
const embeddedSubtitles = ['AllowAll', 'AllowText', 'AllowImage', 'AllowNone'];
const fieldOrder = ['Enabled', 'EnablePhotos', 'EnableRealtimeMonitor', 'EnableLUFSScan', 'EnableChapterImageExtraction',
  'ExtractChapterImagesDuringLibraryScan', 'EnableTrickplayImageExtraction', 'ExtractTrickplayImagesDuringLibraryScan', 'PathInfos',
  'SaveLocalMetadata', 'EnableInternetProviders', 'EnableAutomaticSeriesGrouping', 'EnableEmbeddedTitles', 'EnableEmbeddedExtrasTitles',
  'EnableEmbeddedEpisodeInfos', 'AutomaticRefreshIntervalDays', 'PreferredMetadataLanguage', 'MetadataCountryCode', 'SeasonZeroDisplayName',
  'MetadataSavers', 'DisabledLocalMetadataReaders', 'LocalMetadataReaderOrder', 'DisabledSubtitleFetchers', 'SubtitleFetcherOrder',
  'DisabledMediaSegmentProviders', 'MediaSegmentProviderOrder', 'SkipSubtitlesIfEmbeddedSubtitlesPresent', 'SkipSubtitlesIfAudioTrackMatches',
  'SubtitleDownloadLanguages', 'RequirePerfectSubtitleMatch', 'SaveSubtitlesWithMedia', 'SaveLyricsWithMedia', 'SaveTrickplayWithMedia',
  'DisabledLyricFetchers', 'LyricFetcherOrder', 'PreferNonstandardArtistsTag', 'UseCustomTagDelimiters', 'CustomTagDelimiters',
  'DelimiterWhitelist', 'AutomaticallyAddToCollection', 'AllowEmbeddedSubtitles', 'TypeOptions'] as const satisfies readonly (keyof NativeLibraryOptions)[];
const defaultValueAttributes = new Set(['SaveLyricsWithMedia', 'SaveTrickplayWithMedia', 'PreferNonstandardArtistsTag', 'UseCustomTagDelimiters']);
const absentOptionFiles = new Set<unknown>(['ENOENT', 'not-found', 'EISDIR', 'EACCES', 'EPERM', 'ENOTDIR']);
function copyNonNull<Value extends object>(defaults: Value, source: { [Key in keyof Value]?: Value[Key] | null }): Value {
  for (const name of Object.keys(defaults) as (keyof Value)[]) defaults[name] = structuredClone(source[name] ?? defaults[name]);
  return defaults;
}

// CollectionFolder.SaveLibraryOptions clones through JsonDefaults, whose
// null properties are omitted. Array entries retain their null values.
function cloneOptions(options: LibraryOptions) {
  const { TypeOptions, ...settings } = options;
  const clone = copyNonNull(defaultLibraryOptions(), settings);
  Object.assign(clone, resumeOverrides(settings));
  if (settings.ExcludeFromSearch) clone.ExcludeFromSearch = true;
  clone.PathInfos = clone.PathInfos.map(info => info === null ? null : copyNonNull<LibraryMediaPath>({ Path: '' }, info));
  clone.TypeOptions = (TypeOptions ?? []).map(type => {
    if (type === null) return null;
    const copy = copyNonNull(defaultLibraryItemTypeOptions(), type);
    copy.ImageOptions = copy.ImageOptions.map(image => image === null ? null : copyNonNull<LibraryImageOption>({ Type: 'Primary', Limit: 1, MinWidth: 0 }, image));
    return copy;
  });
  return clone;
}

const xmlEscapes: Readonly<Record<string, string | undefined>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escapedText = (value: unknown) => String(value).replace(/[&<>"\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/gu,
  character => xmlEscapes[character] ?? `&#x${character.charCodeAt(0).toString(16).toUpperCase()};`);

function isArrayField(name: string): name is typeof libraryOptionArrayFields[number] {
  return libraryOptionArrayFields.some(field => field === name);
}

/** Preserve a readable document prefix if enum serialization fails. */
export function serializeLibraryOptions(options: NativeLibraryOptions) {
  let xml = '<?xml version="1.0" encoding="utf-8"?>\n', failure: unknown;
  const stack: string[] = [];
  const open = (name: string, attributes = '') => { xml += `<${name}${attributes}>`; stack.push(name); };
  const close = () => { xml += `</${stack.pop()}>`; };
  const nil = (name: string) => { xml += `<${name} xsi:nil="true"/>`; };
  const scalar = (name: string, value: unknown) => { if (value != null) { open(name); xml += escapedText(value); close(); } };
  const strings = (name: string, values: readonly (string | null)[] | null | undefined) => {
    if (values == null) return;
    open(name); for (const value of values) value == null ? nil('string') : scalar('string', value); close();
  };
  const enumValue = (value: string | number, names: readonly string[]) => {
    const name = typeof value === 'number' ? names[value] : value;
    if (!names.includes(name)) throw Object.assign(new Error('A library option contains an invalid XML enum value.'), { code: 'invalid-library-option-enum' });
    return name;
  };
  open('LibraryOptions', ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema"');
  try {
    for (const name of fieldOrder) {
      const value = options[name];
      if (defaultValueAttributes.has(name) && value === false) continue;
      if (isArrayField(name)) strings(name, options[name]);
      else if (name === 'PathInfos') {
        open(name); for (const info of options.PathInfos) { if (info === null) nil('MediaPathInfo'); else { open('MediaPathInfo'); scalar('Path', info.Path); close(); } } close();
      } else if (name === 'TypeOptions') {
        open(name);
        for (const type of options.TypeOptions) {
          if (type === null) { nil('TypeOptions'); continue; }
          open('TypeOptions'); scalar('Type', type.Type);
          for (const field of libraryTypeArrayFields.slice(0, 4)) strings(field, type[field]);
          open('ImageOptions');
          for (const image of type.ImageOptions) {
            if (image === null) { nil('ImageOption'); continue; }
            open('ImageOption'); scalar('Type', enumValue(image.Type, imageTypes)); scalar('Limit', image.Limit); scalar('MinWidth', image.MinWidth); close();
          }
          close(); for (const field of libraryTypeArrayFields.slice(4)) strings(field, type[field]); close();
        }
        close();
      } else scalar(name, name === 'AllowEmbeddedSubtitles' ? enumValue(options.AllowEmbeddedSubtitles, embeddedSubtitles) : value);
    }
    for (const key of resumeFields) if (options[key] != null) scalar(key, options[key]);
    if (options.ExcludeFromSearch) scalar('ExcludeFromSearch', true);
  } catch (error) { failure = error; }
  while (stack.length) close();
  return { bytes: Buffer.from(xml + '\n'), failure };
}

const identityPathApi = (value: LibraryDirectory) => /^(?:[A-Za-z]:[\\/]|[\\/]{2})/u.test(value ?? '') ? path.win32 : path.posix;

export class LibraryOptionsStore extends EventEmitter<OptionsEvents> {
  #closed = false;
  #tail: Promise<unknown> = Promise.resolve();
  #cache = new Map<LibraryDirectory, LibraryOptions>();
  #directories = new Map<string, LibraryDirectory>();
  declare readonly fileSystem?: OptionsFileSystem;
  declare readonly root: string;
  declare readonly expandPath: ReturnType<typeof createVirtualPathExpander>;
  declare readonly reversePath: ReturnType<typeof createVirtualPathReverser>;
  declare readonly optionsById: LibraryOptionsMap;
  declare readonly onError: NonNullable<LibraryOptionsStoreOptions['onError']>;

  constructor(options: LibraryOptionsStoreOptions) {
    const { fileSystem, programDataPath, optionsById = new Map<string, LibraryOptions>(), onError = () => {} } = options ?? {};
    super(); this.fileSystem = fileSystem;
    if (!programDataPath || !path.isAbsolute(programDataPath)) throw new TypeError('Library options require an absolute native program-data path.');
    this.root = path.resolve(programDataPath);
    this.expandPath = createVirtualPathExpander(options);
    this.reversePath = createVirtualPathReverser(options);
    Object.assign(this, { optionsById, onError });
  }
  #enqueue<Result>(operation: () => Promise<Result>) {
    if (this.#closed) return Promise.reject(libraryError(503, 'Library options storage is closing.'));
    const result = this.#tail.then<Result>(operation); this.#tail = result.catch(() => {}); return result;
  }
  #publishRegistered(directory: LibraryDirectory, options: LibraryOptions) {
    for (const [key, registered] of this.#directories) if (registered === directory) {
      if (this.optionsById instanceof Map) this.optionsById.set(key, options); else this.optionsById[key] = options;
    }
  }
  #publish(directory: LibraryDirectory, options: LibraryOptions) {
    this.#cache.set(directory, options);
    this.#publishRegistered(directory, options);
  }
  #report(error: unknown) {
    try { void Promise.resolve(this.onError(error)).catch(() => {}); }
    catch { /* Cache invalidation reporting cannot change its result. */ }
  }
  #access() {
    if (!this.fileSystem) throw new TypeError('Library options require mapped file access.');
    return this.fileSystem;
  }

  async #filename(directory: LibraryDirectory) {
    const api = identityPathApi(directory);
    if (typeof directory !== 'string' || !api.isAbsolute(directory)) throw libraryError(400, 'An absolute library identity path is required.');
    const filename = api.join(directory, 'options.xml');
    // Identity paths may belong to another operating system or instance root.
    // Only an explicit storage mapping authorizes their backend; adapters and
    // mount capabilities enforce link rejection and write permissions.
    try { this.#access().resolve(filename); }
    catch (error) {
      if (failureProperty(error, 'code') !== 'not-found') throw error;
      throw Object.assign(libraryError(501, 'Library options require an explicit storage mapping.'), { code: 'unmapped-path', cause: error });
    }
    return filename;
  }
  async #get(directory: LibraryDirectory) {
    const cached = this.#cache.get(directory);
    if (cached) return cached;
    const filename = await this.#filename(directory);
    let options: NativeLibraryOptions;
    try { options = parseLibraryOptions(decodeNativeText(await this.#access().readFile(filename)), { expandPath: this.expandPath }); }
    catch (error) {
      if (!absentOptionFiles.has(failureProperty(error, 'code'))) this.#report(error);
      options = defaultLibraryOptions();
    }
    this.#publish(directory, options); return options;
  }
  async #reload(directory: LibraryDirectory) {
    let filename: string;
    try { filename = await this.#filename(directory); }
    catch (error) {
      this.#report(error);
      const options = defaultLibraryOptions();
      // Keep unsafe paths out of the directory cache so a later direct get
      // still performs the authoritative path check and rejects them.
      this.#publishRegistered(directory, options);
      return options;
    }
    let options: NativeLibraryOptions;
    try { options = parseLibraryOptions(decodeNativeText(await this.#access().readFile(filename)), { expandPath: this.expandPath }); }
    catch (error) {
      if (!absentOptionFiles.has(failureProperty(error, 'code'))) this.#report(error);
      options = defaultLibraryOptions();
    }
    this.#publish(directory, options); return options;
  }
  get(directory: LibraryDirectory) { return this.#enqueue(() => this.#get(directory)); }
  bind(id: string, directory: LibraryDirectory) {
    return this.#enqueue(async () => {
      this.#directories.set(idKey(id), directory);
      const options = await this.#get(directory); this.#publish(directory, options); return options;
    });
  }
  save(directory: string, options: LibraryOptions) {
    return this.#enqueue(async () => {
      const filename = await this.#filename(directory);
      this.#publish(directory, options);
      const clone = cloneOptions(options);
      for (const info of clone.PathInfos) {
        if (info === null) throw new TypeError("Cannot read properties of null (reading 'Path')");
        if (info.Path != null && info.Path !== '') info.Path = this.reversePath(info.Path);
      }
      const handle = await this.#access().open(filename, 'w');
      let failed = false;
      try {
        const { bytes, failure } = serializeLibraryOptions(clone);
        await handle.writeFile(bytes);
        if (failure) throw failure;
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        if (failed && 'abort' in handle && typeof handle.abort === 'function') await handle.abort();
        else await handle.close();
      }
      this.emit('updated', { LibraryPath: directory, LibraryOptions: options });
    });
  }
  clear() {
    return this.#enqueue(async () => {
      this.#cache.clear();
      for (const directory of new Set(this.#directories.values())) await this.#reload(directory);
    });
  }
  close() { this.#closed = true; return this.#tail; }
}
