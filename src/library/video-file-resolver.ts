import { extraRules, isVideoExtraDirectory } from './video-extra-rules.js';
import path from 'node:path';
import { cleanMetadataName, parseMetadataName } from '../metadata/naming.js';
import { clrTrim } from '../metadata/whitespace.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { audioNativeType } from './audio-item-resolver.js';
import { nativeDirectoryName, nativeFileName, sameNativePath } from './native-path.js';
import { sameId } from './records.js';
import { configuredTypeForPath } from './scan-context.js';
import { resolveEpisodePath } from '../metadata/episode-naming.js';
import episodeNamingOptions from '../metadata/episode-patterns.json' with { type: 'json' };
import { checkAbort } from '../storage/errors.js';
import { failureProperty } from '../core/operation-failure.js';
import { preserveResolutionReadFailure } from './directory-item-resolver.js';
import type { Localization } from '../core/i18n.js';
import type { MetadataLogger } from '../metadata/contracts.js';
import type { StorageRequest } from '../storage/contracts.js';
import type { PeekResolverDirectory, ResolverBatchContext, ResolverCandidate, ResolverCandidateContext,
  ResolverClaim, ResolverCollection, ResolverDirectorySnapshot, ResolverDraft, ResolverParent } from './directory-resolver-contracts.js';

export const videoNativeType = 'MediaBrowser.Controller.Entities.Video';
export const movieNativeType = 'MediaBrowser.Controller.Entities.Movies.Movie';
export const musicVideoNativeType = 'MediaBrowser.Controller.Entities.MusicVideo';
export const trailerNativeType = 'MediaBrowser.Controller.Entities.Trailer';
const episodeNativeType = 'MediaBrowser.Controller.Entities.TV.Episode';

type VideoCandidate = Pick<ResolverCandidate, 'identityPath'> & { entry: Pick<ResolverCandidate['entry'], 'kind' | 'name'> };
type DiscType = 'Dvd' | 'BluRay';
type VideoSource = { VideoType: 'Iso'; IsoType: DiscType | null; IsPlaceHolder?: undefined; IsShortcut?: undefined }
  | { VideoType: 'VideoFile' | DiscType; IsoType?: undefined; IsPlaceHolder?: boolean; IsShortcut?: boolean };
type IsoClassifier<Candidate> = (candidate: Candidate, options: StorageRequest) => unknown;
interface VideoSourceOptions<Candidate> extends StorageRequest {
  classifyIso?: IsoClassifier<Candidate>;
  logger?: Partial<MetadataLogger>;
}
type ExtraLocalization = Partial<Pick<Localization, 'serverCulture' | 'text' | 'format'>>;
interface VideoResolverOptions extends Pick<VideoSourceOptions<ResolverCandidate>, 'classifyIso' | 'logger'> {
  localization?: ExtraLocalization | null;
}

interface StackGroup {
  name: string;
  numerical: boolean;
  partType: string;
  partNumbers: Set<string>;
}
interface VideoGroup {
  name: string;
  year?: number | null;
  primary: ResolverCandidate;
  parts: ResolverCandidate[];
  alternates: VideoGroup[];
}
interface VideoResolutionPolicy {
  nativeType: string;
  parseName: boolean;
  supportMultiVersion: boolean;
  collapseDirectory?: boolean;
  episodeVersions?: boolean;
}
type VideoDraftData = {
  VideoType?: VideoSource['VideoType'];
  IsoType?: DiscType | null;
  IsPlaceHolder?: boolean;
  IsShortcut?: boolean;
  LocalAlternateVersions?: string[];
  AdditionalParts?: string[];
  Video3DFormat?: Video3DFormat;
};
type VideoDraft = ResolverDraft & { data?: VideoDraftData; initialColumns?: { ProductionYear: number } };
type NamedVideoDraft = VideoDraft & { Name: string };
type VideoClaimSource = { primary: ResolverCandidate; itemSource?: ResolverCandidate; draft: VideoDraft | null };
type VideoClaim = ResolverClaim & {
  draft: VideoDraft;
  localAlternates?: VideoClaimSource[];
  ownedParts?: VideoClaimSource[];
  ownedExtras?: ExtraClaim<ResolverCandidate>[];
  ownedExtraScopes?: ResolverCandidate[];
  directoryParts?: ResolverCandidate[];
};
type ExtraRule = (typeof extraRules)[number];
interface MatchedExtraClassification {
  valid: boolean;
  extraTypeValue: ExtraRule['extraType'];
  ruleType: ExtraRule['ruleType'];
  ruleToken: ExtraRule['token'];
  resolvedName: string;
  resolvedYear: number | null;
  nativeType: typeof audioNativeType | typeof trailerNativeType | typeof videoNativeType;
}
interface ExtraObservation<Candidate> {
  candidate: Candidate;
  classification: MatchedExtraClassification;
  isInMixedFolder: boolean;
  nested: boolean;
}
interface ExtraCollectionOptions<Candidate> {
  ownerIsDirectory?: boolean;
  resolveExtra?(source: ExtraObservation<Candidate>): boolean | PromiseLike<boolean>;
}
interface ExtraClaim<Candidate> {
  primary: Candidate;
  nativeType: MatchedExtraClassification['nativeType'];
  extraType: ExtraRule['extraType'];
  owner: Candidate;
  draft: NamedVideoDraft & { columns: { IsInMixedFolder: boolean } };
}
interface VideoClaimOptions {
  ownedExtras?: ExtraClaim<ResolverCandidate>[];
  ownedExtraScopes?: ResolverCandidate[];
  additionalConsumed?: ResolverCandidate[];
}

const videoExtensions = new Set([
  '.001', '.3g2', '.3gp', '.amv', '.asf', '.asx', '.avi', '.bin', '.bivx', '.divx', '.dv', '.dvr-ms',
  '.f4v', '.fli', '.flv', '.ifo', '.img', '.iso', '.m2t', '.m2ts', '.m2v', '.m4v', '.mkv', '.mk3d', '.mov', '.mp4',
  '.mpe', '.mpeg', '.mpg', '.mts', '.mxf', '.nrg', '.nsv', '.nuv', '.ogm', '.ogv', '.pva', '.qt', '.rec',
  '.rm', '.rmvb', '.strm', '.svq3', '.tp', '.ts', '.ty', '.viv', '.vob', '.vp3', '.webm', '.wmv', '.wtv', '.xvid'
]);
const stubExtensions = new Set(episodeNamingOptions.StubFileExtensions.map(extension => extension.toLowerCase()));
const nativeVideoFileExtensions = new Set(videoExtensions);
const audioExtensions = new Set([
  '.669', '.3gp', '.aa', '.aac', '.aax', '.ac3', '.act', '.adp', '.adplug', '.adx', '.afc', '.amf',
  '.aif', '.aifc', '.aiff', '.alac', '.amr', '.ape', '.ast', '.au', '.awb', '.cda', '.cue', '.dmf',
  '.dsf', '.dsm', '.dsp', '.dts', '.dvf', '.eac3', '.ec3', '.far', '.flac', '.gdm', '.gsm', '.gym',
  '.hps', '.imf', '.it', '.m15', '.m4a', '.m4b', '.mac', '.med', '.mka', '.mmf', '.mod', '.mogg',
  '.mp2', '.mp3', '.mpa', '.mpc', '.mpp', '.mp+', '.msv', '.nmf', '.nsf', '.nsv', '.oga', '.ogg',
  '.okt', '.opus', '.pls', '.ra', '.rf64', '.rm', '.s3m', '.sfx', '.shn', '.sid', '.stm', '.strm',
  '.ult', '.uni', '.vox', '.wav', '.wma', '.wv', '.xm', '.xsp', '.ymf'
]);
const extraTypeNames = Object.freeze([
  'Unknown', 'Clip', 'Trailer', 'BehindTheScenes', 'DeletedScene', 'Interview', 'Scene', 'Sample',
  'ThemeSong', 'ThemeVideo', 'Featurette', 'Short'
]);
const extraTypeResourceKeys = Object.freeze([
  'NameExtraUnknown', 'NameExtraClip', 'NameExtraTrailer', 'NameExtraBehindTheScenes',
  'NameExtraDeletedScene', 'NameExtraInterview', 'NameExtraScene', 'NameExtraSample', 'NameExtraThemeSong',
  'NameExtraThemeVideo', 'NameExtraFeaturette', 'NameExtraShort'
]);
const englishExtraNames = Object.freeze([
  'Extra', 'Clip', 'Trailer', 'Behind The Scenes', 'Deleted Scene', 'Interview', 'Scene', 'Sample',
  'Theme Song', 'Theme Video', 'Featurette', 'Short'
]);
const extraSuffixes = [
  '-trailer', '.trailer', '_trailer', '- trailer', '-sample', '.sample', '_sample', '- sample', '-scene',
  '-clip', '-interview', '-behindthescenes', '-deleted', '-deletedscene', '-featurette', '-short', '-extra', '-other'
];
const stackPattern = /^(.*?)(?:(?<=[\]\)}])|[ _.-]+)[([]?(cd|dvd|part|pt|disc|disk)[ _.-]*([0-9]+|[a-d])[)\]]?$/iu;
const directoryStackPattern = /^(.*?)(?:(?<=[\]\)}])|[ _.-]+)[([]?(cd|dvd|part|pt|disc|disk)[ _.-]*([0-9]+|[a-d])[)\]]?(?:\.[^.]+)?$/iu;
const withheld = Object.freeze({ withhold: true });
const weakDiscObservation = Symbol('weak-disc-observation');
const currentCultureComparer = new Intl.Collator(undefined, { sensitivity: 'variant' });

const format3DRules = Object.freeze([
  ['3d', 'hsbs'], ['3d', 'sbs'], ['3d', 'htab'], ['3d', 'tab'],
  [null, 'fsbs'], [null, 'hsbs'], [null, 'sbs'], [null, 'ftab'],
  [null, 'htab'], [null, 'tab'], [null, 'sbs3d'], [null, 'mvc']
] as const);
const video3DFormats = Object.freeze({ fsbs: 'FullSideBySide', ftab: 'FullTopAndBottom',
  hsbs: 'HalfSideBySide', sbs: 'HalfSideBySide', sbs3d: 'HalfSideBySide',
  htab: 'HalfTopAndBottom', tab: 'HalfTopAndBottom', mvc: 'MVC' });
type Video3DFormat = (typeof video3DFormats)[keyof typeof video3DFormats];

/** Frozen Format3DParser token boundaries and ordered rule precedence. */
export function video3DFormatFromPath(identityPath: unknown) {
  const tokens = String(identityPath).split(/[()._\[\]\- ]/u);
  for (const [prefix, token] of format3DRules) {
    let foundPrefix = prefix == null;
    for (const value of tokens) {
      if (!foundPrefix) {
        foundPrefix = ordinalIgnoreCaseEquals(value, prefix);
        continue;
      }
      if (ordinalIgnoreCaseEquals(value, token)) return video3DFormats[token];
    }
  }
  return null;
}

function fileParts(name: string) {
  const index = name.lastIndexOf('.');
  return index > 0 ? { stem: name.slice(0, index), extension: name.slice(index).toLowerCase() }
    : { stem: name, extension: '' };
}

function videoSourceFields(name: string, identityPath = name): VideoSource {
  const { stem, extension } = fileParts(name);
  if (extension === '.iso' || extension === '.img') return { VideoType: 'Iso',
    IsoType: /dvd/iu.test(identityPath) ? 'Dvd' : /bluray/iu.test(identityPath) ? 'BluRay' : null };
  if (stubExtensions.has(extension)) {
    const token = fileParts(stem).extension.slice(1);
    const type = episodeNamingOptions.StubTypes.find(rule => ordinalIgnoreCaseEquals(token, rule.Token))?.StubType;
    return { VideoType: type === 'dvd' ? 'Dvd' : type === 'bluray' ? 'BluRay' : 'VideoFile', IsPlaceHolder: true };
  }
  return { VideoType: 'VideoFile', ...(extension === '.strm' ? { IsShortcut: true } : {}) };
}

export async function resolveVideoSourceFields<Candidate extends VideoCandidate>(candidate: Candidate,
  options: VideoSourceOptions<Candidate> = {}): Promise<VideoSource> {
  const { classifyIso, logger = {}, signal } = options;
  const fields = videoSourceFields(candidate.entry.name, candidate.identityPath);
  if (fields.VideoType !== 'Iso') return fields;
  checkAbort(signal);
  if (fields.IsoType != null) return fields;
  if (typeof classifyIso !== 'function') throw preserveResolutionReadFailure(new TypeError('ISO resolution requires a storage classifier.'));
  let type: unknown;
  try {
    type = await classifyIso(candidate, { signal });
    checkAbort(signal);
  } catch (error) {
    if (signal?.aborted) throw preserveResolutionReadFailure(error);
    if (error == null) throw new TypeError(`Cannot read properties of ${error} (reading 'name')`);
    if (failureProperty(error, 'name') === 'AbortError') throw preserveResolutionReadFailure(error);
    const code = failureProperty(error, 'code');
    if (code === 'cancelled' || code === 'version-changed') throw preserveResolutionReadFailure(error);
    logger.error?.(error, `Error opening UDF/ISO image: ${candidate.identityPath}`);
    return fields;
  }
  if (type != null && type !== 'Dvd' && type !== 'BluRay') throw preserveResolutionReadFailure(new TypeError('The ISO classifier returned an invalid disc type.'));
  return { ...fields, IsoType: type ?? null };
}

export function isNativeVideoFileName(name: unknown) {
  const { stem, extension } = fileParts(String(name));
  return Boolean(stem) && nativeVideoFileExtensions.has(extension);
}

const pathApiFor = (value: string) => String(value).includes('\\') ? path.win32 : path.posix;
const ordinalIgnoreCase = (left: unknown, right: unknown) => ordinalIgnoreCaseEquals(String(left), String(right));
const startsWithOrdinalIgnoreCase = (value: string, prefix: string) => prefix.length <= value.length
  && ordinalIgnoreCase(value.slice(0, prefix.length), prefix);
const endsWithOrdinalIgnoreCase = (value: string, suffix: string) => suffix.length <= value.length
  && ordinalIgnoreCase(value.slice(value.length - suffix.length), suffix);

function trimVideoFlagDelimiters(value: unknown) {
  let result = String(value ?? '').trimEnd();
  while (result && '()-._[]'.includes(result[result.length - 1])) result = result.slice(0, -1);
  return result.trimEnd();
}

function matchedExtraRule(candidatePath: string, libraryRoot: string | null = '') {
  const api = pathApiFor(candidatePath);
  const { extension, stem } = fileParts(api.basename(candidatePath));
  const trimmedStem = stem.replace(/[0-9]+$/u, '');
  const directory = api.dirname(candidatePath);
  const directoryName = api.basename(directory);
  for (const rule of extraRules) {
    if (rule.mediaType === 'Audio' ? !audioExtensions.has(extension) : !videoExtensions.has(extension)) continue;
    const match = rule.ruleType === 'Filename' ? ordinalIgnoreCase(trimmedStem, rule.token)
      : rule.ruleType === 'Suffix' ? endsWithOrdinalIgnoreCase(trimmedStem, rule.token)
        : ordinalIgnoreCase(directoryName, rule.token) && !ordinalIgnoreCase(directory, libraryRoot);
    if (match) return rule;
  }
  return null;
}

export function isPotentialVideoExtraCandidate(candidate: Partial<VideoCandidate> | null | undefined) {
  if (!candidate?.entry || typeof candidate.identityPath !== 'string') return false;
  return candidate.entry.kind === 'directory'
    ? isVideoExtraDirectory(candidate.entry.name)
    : candidate.entry.kind === 'file' && matchedExtraRule(candidate.identityPath) != null;
}

/**
 * Portable projection of the frozen ExtraRuleResolver and
 * ExtraResolver.TryGetExtraTypeForOwner naming contract. The native fixture
 * pins this helper independently from scan ownership and persistence.
 */
export function resolveVideoExtraCandidate(ownerPath: string, candidatePath: string, { libraryRoot = '', ownerIsDirectory = false } = {}) {
  const ownerApi = pathApiFor(ownerPath), candidateApi = pathApiFor(candidatePath);
  const ownerExtension = ownerApi.extname(ownerPath);
  const candidateExtension = candidateApi.extname(candidatePath);
  const ownerStem = ownerApi.basename(ownerPath, ownerExtension);
  const candidateStem = candidateApi.basename(candidatePath, candidateExtension);
  const owner = parseMetadataName(ownerStem);
  const resolved = parseMetadataName(candidateStem);
  const rule = matchedExtraRule(candidatePath, libraryRoot);
  if (!rule) return Object.freeze({
    valid: false, extraType: null, extraTypeValue: null, ruleType: null, ruleToken: null,
    resolvedName: videoExtensions.has(candidateExtension.toLowerCase()) ? resolved.Name : null,
    resolvedYear: videoExtensions.has(candidateExtension.toLowerCase()) ? resolved.Year : null,
    nativeType: null
  });
  const candidateName = trimVideoFlagDelimiters(resolved.Name);
  const rawOwnerName = trimVideoFlagDelimiters(ownerStem);
  const parsedOwnerName = trimVideoFlagDelimiters(owner.Name);
  let valid = Boolean(rawOwnerName) && startsWithOrdinalIgnoreCase(candidateName, rawOwnerName)
    || Boolean(parsedOwnerName) && startsWithOrdinalIgnoreCase(candidateName, parsedOwnerName)
      && resolved.Year === owner.Year;
  if (!valid) {
    const candidateParent = rule.ruleType === 'DirectoryName'
      ? candidateApi.dirname(candidateApi.dirname(candidatePath)) : candidateApi.dirname(candidatePath);
    const ownerDirectory = ownerIsDirectory ? ownerPath : ownerApi.dirname(ownerPath);
    valid = Boolean(candidateParent) && Boolean(ownerDirectory) && ordinalIgnoreCase(candidateParent, ownerDirectory);
  }
  const nativeType = rule.extraType === 2 ? trailerNativeType
    : rule.extraType === 8 ? audioNativeType : videoNativeType;
  return Object.freeze({
    valid,
    extraType: extraTypeNames[rule.extraType],
    extraTypeValue: rule.extraType,
    ruleType: rule.ruleType,
    ruleToken: rule.token,
    resolvedName: resolved.Name,
    resolvedYear: resolved.Year,
    nativeType
  });
}

function extraVideo(stem: string, extension: string) {
  const lower = stem.toLowerCase();
  const trimmed = lower.replace(/[0-9]+$/u, '');
  return /\bsample\b/iu.test(stem) || !stubExtensions.has(extension)
    && (['trailer', 'sample'].includes(trimmed) || extraSuffixes.some(suffix => trimmed.endsWith(suffix)));
}

function recognizedVideo(candidate: VideoCandidate) {
  if (candidate?.entry?.kind !== 'file') return false;
  const { stem, extension } = fileParts(candidate.entry.name);
  return Boolean(stem) && (videoExtensions.has(extension) || stubExtensions.has(extension));
}

function stackMetadata(candidate: VideoCandidate) {
  if (!recognizedVideo(candidate)) return null;
  const { stem, extension } = fileParts(candidate.entry.name);
  if (extraVideo(stem, extension)) return null;
  const match = stackPattern.exec(stem);
  if (!match) return null;
  return {
    name: match[1],
    partType: match[2],
    partNumber: match[3],
    numerical: /^\d+$/u.test(match[3])
  };
}

function resolveFileStacks<Candidate extends VideoCandidate>(candidates: readonly Candidate[]) {
  const groups = new Map<string, StackGroup & { files: Candidate[] }>();
  const ordered = candidates.filter(recognizedVideo).toSorted((left, right) =>
    left.identityPath < right.identityPath ? -1 : left.identityPath > right.identityPath ? 1 : 0);
  for (const candidate of ordered) {
    const metadata = stackMetadata(candidate);
    if (!metadata) continue;
    let group = groups.get(metadata.name);
    if (!group) {
      group = { name: metadata.name, numerical: metadata.numerical,
        partType: metadata.partType, partNumbers: new Set(), files: [] };
      groups.set(metadata.name, group);
    }
    const numberKey = metadata.partNumber.toLowerCase();
    if (group.files.length && (!ordinalIgnoreCase(group.partType, metadata.partType)
      || group.partNumbers.has(numberKey) || group.numerical !== metadata.numerical)) continue;
    group.partNumbers.add(numberKey);
    group.files.push(candidate);
  }
  return [...groups.values()].filter(group => group.files.length > 1);
}

function resolveDirectoryStacks(candidates: readonly ResolverCandidate[]) {
  const groups = new Map<string, StackGroup & { directories: ResolverCandidate[] }>();
  for (const candidate of candidates) {
    const match = directoryStackPattern.exec(candidate.entry.name);
    if (!match) continue;
    const metadata = {
      name: match[1],
      partType: match[2],
      partNumber: match[3],
      numerical: /^\d+$/u.test(match[3])
    };
    let group = groups.get(metadata.name);
    if (!group) {
      group = { name: metadata.name, numerical: metadata.numerical,
        partType: metadata.partType, partNumbers: new Set(), directories: [] };
      groups.set(metadata.name, group);
    }
    const numberKey = metadata.partNumber.toLowerCase();
    if (group.directories.length && (!ordinalIgnoreCase(group.partType, metadata.partType)
      || group.partNumbers.has(numberKey) || group.numerical !== metadata.numerical)) continue;
    group.partNumbers.add(numberKey);
    group.directories.push(candidate);
  }
  return [...groups.values()].filter(group => group.directories.length > 1);
}

// The single-path GenericVideoResolver contract is separate from the scan's
// multi-item grouping/consumption contract. Neither may infer the other's role.
export function resolveOrdinaryVideoFile(candidate: VideoCandidate, { nativeType = videoNativeType, parseName = false }: {
  nativeType?: string;
  parseName?: boolean;
} = {}) {
  if (!recognizedVideo(candidate)) return null;
  const { stem } = fileParts(candidate.entry.name);
  const extra = matchedExtraRule(candidate.identityPath);
  const name = extra?.ruleType === 'Suffix' && endsWithOrdinalIgnoreCase(stem, extra.token)
    ? stem.slice(0, -extra.token.length) : stem;
  const parsed = parseName ? parseMetadataName(name) : { Name: name, Year: null };
  const Video3DFormat = video3DFormatFromPath(candidate.identityPath);
  return { NativeType: nativeType, Type: nativeType.split('.').at(-1), Path: candidate.identityPath,
    Name: parsed.Name, ProductionYear: parsed.Year, ...videoSourceFields(candidate.entry.name, candidate.identityPath),
    ...(Video3DFormat == null ? {} : { Video3DFormat }),
    ExtraType: extra ? extraTypeNames[extra.extraType] : null };
}

export function additionalVideoStackParts(identityPath: string, candidates: readonly VideoCandidate[]) {
  return resolveFileStacks(candidates).find(stack => ordinalIgnoreCase(stack.files[0].identityPath, identityPath))
    ?.files.slice(1).map(candidate => candidate.identityPath) ?? [];
}

function discStructure(parent?: ResolverParent | null, root?: ResolverParent | null) {
  if (typeof parent?.Path !== 'string' || typeof root?.Path !== 'string') return false;
  const relative = parent.Path.slice(root.Path.length).replaceAll('\\', '/');
  return relative.split('/').some(segment => ['video_ts', 'bdmv'].includes(segment.toLowerCase()));
}

function pathLeaf(value: unknown) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\\/]+$/u, '').split(/[\\/]/u).at(-1) ?? '';
}

function numericOrdinalCompare(left: unknown, right: unknown) {
  const leftParts = String(left).match(/\d+|\D+/gu) ?? [];
  const rightParts = String(right).match(/\d+|\D+/gu) ?? [];
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index++) {
    if (leftParts[index] == null) return -1;
    if (rightParts[index] == null) return 1;
    const leftPart = leftParts[index], rightPart = rightParts[index];
    if (/^\d+$/u.test(leftPart) && /^\d+$/u.test(rightPart)) {
      const leftNumber = BigInt(leftPart), rightNumber = BigInt(rightPart);
      if (leftNumber !== rightNumber) return leftNumber < rightNumber ? -1 : 1;
      if (leftPart.length !== rightPart.length) return leftPart.length - rightPart.length;
    } else {
      const foldedLeft = leftPart.toLowerCase(), foldedRight = rightPart.toLowerCase();
      if (foldedLeft !== foldedRight) return foldedLeft < foldedRight ? -1 : 1;
      if (leftPart !== rightPart) return leftPart < rightPart ? -1 : 1;
    }
  }
  return 0;
}

const resolutionMatch = (candidate: VideoCandidate) => /[0-9]{3,}[ip]/iu.exec(fileParts(candidate.entry.name).stem)?.[0] ?? null;

function eligibleMovieVersion(prefix: string, candidate: VideoCandidate) {
  const { stem } = fileParts(candidate.entry.name);
  if (!startsWithOrdinalIgnoreCase(stem, prefix)) return false;
  const remainder = clrTrim(cleanMetadataName(clrTrim(stem.slice(prefix.length))));
  return !remainder || ['-', '_', '.'].includes(remainder[0]) || /^\[[^\]]*\]/u.test(remainder);
}

function organizeAlternateVersions(groups: readonly VideoGroup[], primaryOverride?: VideoGroup, nameOverride?: string) {
  const resolution = groups.filter(group => resolutionMatch(group.primary) != null).sort((left, right) => {
    const byResolution = numericOrdinalCompare(resolutionMatch(right.primary), resolutionMatch(left.primary));
    return byResolution || numericOrdinalCompare(fileParts(left.primary.entry.name).stem,
      fileParts(right.primary.entry.name).stem);
  });
  const other = groups.filter(group => resolutionMatch(group.primary) == null)
    .sort((left, right) => numericOrdinalCompare(fileParts(left.primary.entry.name).stem,
      fileParts(right.primary.entry.name).stem));
  const ordered = [...resolution, ...other];
  const primary = primaryOverride ?? ordered.find(group => group.parts.length) ?? ordered[0];
  return { ...primary, ...(nameOverride == null ? {} : { name: nameOverride }),
    alternates: ordered.filter(group => group !== primary) };
}

function organizeMovieGroups(parent: ResolverParent | null | undefined, groups: VideoGroup[]) {
  const prefix = pathLeaf(parent?.Path);
  if (!prefix || prefix.length <= 1 || !groups.length) return groups;
  if (groups.some(group => group.year !== groups[0].year || !eligibleMovieVersion(prefix, group.primary))) return groups;
  const exact = groups.find(group => fileParts(group.primary.entry.name).stem === prefix);
  return [organizeAlternateVersions(groups, exact, prefix)];
}

function organizeEpisodeGroups(groups: readonly VideoGroup[]) {
  const result: VideoGroup[] = [], episodes = new Map<string, VideoGroup[]>();
  for (const group of groups) {
    // Guessed episode numbers must not merge physically separate episodes.
    const episode = resolveEpisodePath(group.primary.identityPath, { optimistic: false });
    const key = episode?.IsByDate
      ? episode.Year != null && episode.Month != null && episode.Day != null
        ? `D${episode.Year}${String(episode.Month).padStart(2, '0')}${String(episode.Day).padStart(2, '0')}` : null
      : episode?.SeasonNumber != null && episode.EpisodeNumber != null
        ? `S${episode.SeasonNumber}E${episode.EpisodeNumber}` : null;
    if (key == null) { result.push(group); continue; }
    const versions = episodes.get(key) ?? [];
    versions.push(group);
    episodes.set(key, versions);
  }
  for (const versions of episodes.values()) result.push(versions.length === 1
    ? versions[0] : organizeAlternateVersions(versions));
  return result;
}

function resolveVideoGroups(parent: ResolverParent | null | undefined, candidates: readonly ResolverCandidate[],
  parseName: boolean, supportMultiVersion: boolean, episodeVersions = false) {
  const parsedNames = new Map<ResolverCandidate, { Name: string; Year: number | null }>();
  const videos = candidates.filter(candidate => {
    if (!recognizedVideo(candidate)) return false;
    const { stem, extension } = fileParts(candidate.entry.name);
    if (extraVideo(stem, extension) || matchedExtraRule(candidate.identityPath, parent?.Path) != null) return false;
    const parsed = parseName ? parseMetadataName(stem) : { Name: stem, Year: null };
    if (!clrTrim(parsed.Name)) return false;
    parsedNames.set(candidate, parsed);
    return true;
  });
  const stacks = resolveFileStacks(videos);
  const stacked = new Set(stacks.flatMap(stack => stack.files));
  const groups: VideoGroup[] = stacks.map(stack => {
    const primary = stack.files[0], parsed = parsedNames.get(primary)!;
    return {
      name: parseName && clrTrim(stack.name) ? stack.name : parsed.Name,
      year: parsed.Year ?? null,
      primary,
      parts: stack.files.slice(1),
      alternates: []
    };
  });
  for (const primary of videos) {
    if (stacked.has(primary)) continue;
    const parsed = parsedNames.get(primary)!;
    groups.push({ name: parsed.Name, year: parsed.Year ?? null, primary, parts: [], alternates: [] });
  }
  return !supportMultiVersion ? groups : episodeVersions ? organizeEpisodeGroups(groups) : organizeMovieGroups(parent, groups);
}

function videoResolutionPolicy(collectionContext: ResolverCollection | null | undefined, multiple = false,
  parent?: ResolverParent | null): VideoResolutionPolicy | null {
  const type = collectionContext?.collectionType;
  if (type === null && multiple) return {
    nativeType: parent == null ? videoNativeType : movieNativeType,
    parseName: parent != null, supportMultiVersion: false
  };
  if (type === null) return { nativeType: movieNativeType, parseName: true, supportMultiVersion: true, collapseDirectory: true };
  // Photos libraries admit video files, but their directories remain
  // PhotoAlbum/Folder rather than movie or disc directory candidates.
  if (type === 'photos' && multiple) return { nativeType: videoNativeType, parseName: false, supportMultiVersion: false };
  if (type === 'tvshows' && multiple) return { nativeType: episodeNativeType, parseName: true, supportMultiVersion: true, episodeVersions: true };
  if (type === 'movies') return { nativeType: movieNativeType, parseName: true, supportMultiVersion: true, collapseDirectory: true };
  if (type === 'musicvideos') return { nativeType: musicVideoNativeType, parseName: false, supportMultiVersion: true, collapseDirectory: true };
  if (type === 'homevideos') return { nativeType: videoNativeType, parseName: false, supportMultiVersion: false, collapseDirectory: false };
  return null;
}

function mixedVideoParentExcluded(parent: ResolverParent | null | undefined, collectionContext: ResolverCollection | null | undefined) {
  return parent?.IsRoot === true || [parent, ...(collectionContext?.parents ?? [])]
    .some(value => {
      const type = value?.NativeType ?? value?.Type;
      return type === 'MediaBrowser.Controller.Entities.TV.Series' || type === 'Series';
    });
}

const hasTvMarker = (candidates: readonly VideoCandidate[]) =>
  candidates.some(candidate => ['tvshow.nfo', 'season.nfo'].includes(candidate.entry.name.toLowerCase()));

function draft(candidate: ResolverCandidate, parseName: boolean, isInMixedFolder: boolean,
  nameOverride?: string): (NamedVideoDraft & { data: VideoDraftData }) | null {
  const { stem } = fileParts(candidate.entry.name);
  const parsed = parseName ? parseMetadataName(stem) : { Name: stem, Year: null };
  const Name = nameOverride ?? parsed.Name;
  if (!clrTrim(Name)) return null;
  const Video3DFormat = video3DFormatFromPath(candidate.identityPath);
  return {
    Name,
    IsFolder: false,
    MediaType: 'Video',
    SourceType: 'Library',
    columns: { IsInMixedFolder: isInMixedFolder },
    ...(parsed.Year == null ? {} : { initialColumns: { ProductionYear: parsed.Year } }),
    data: { ...videoSourceFields(candidate.entry.name, candidate.identityPath), LocalAlternateVersions: [],
      ...(Video3DFormat == null ? {} : { Video3DFormat }) }
  };
}

function discDraft(candidate: ResolverCandidate, videoType: DiscType): VideoDraft {
  const Video3DFormat = video3DFormatFromPath(candidate.identityPath);
  return {
    IsFolder: false,
    MediaType: 'Video',
    SourceType: 'Library',
    columns: { IsInMixedFolder: false },
    data: {
      VideoType: videoType,
      LocalAlternateVersions: [],
      ...(Video3DFormat == null ? {} : { Video3DFormat })
    }
  };
}

const discClaim = (directory: ResolverCandidate, nativeType: string, videoType: DiscType): VideoClaim => ({
  nativeType,
  primary: directory,
  consumedPaths: [directory],
  traversal: 'none',
  draft: discDraft(directory, videoType)
});

function directDiscMember(candidate: ResolverCandidate, directory: ResolverCandidate) {
  if (!candidate?.entry || !['file', 'directory'].includes(candidate.entry.kind)
    || typeof candidate.entry.name !== 'string' || !candidate.entry.name
    || typeof candidate.identityPath !== 'string' || typeof candidate.accessPath !== 'string') return false;
  const windows = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/u.test(candidate.identityPath);
  return sameNativePath(nativeDirectoryName(candidate.identityPath, { windows }), directory.identityPath)
    && path.posix.dirname(candidate.accessPath) === path.posix.normalize(directory.accessPath);
}

async function resolveDirectDiscDirectory(directory: ResolverCandidate, snapshot: ResolverDirectorySnapshot,
  nativeType: string, peekDirectory: PeekResolverDirectory) {
  for (const child of snapshot.candidates) {
    if (child?.entry?.kind === 'directory') {
      if (ordinalIgnoreCase(child.entry.name, 'bdmv')) {
        if (!directDiscMember(child, directory)) return withheld;
        return discClaim(directory, nativeType, 'BluRay');
      }
      if (!ordinalIgnoreCase(child.entry.name, 'video_ts')) continue;
      if (!directDiscMember(child, directory)) return withheld;
      // Native IsDvdDirectory uses DirectoryService.GetFilePaths directly;
      // Core/DotIgnore filtering must not hide the VOB marker from this probe.
      const nested = await peekDirectory(child, { forExtras: true });
      // IsDvdDirectory relies on a complete direct file observation. A weak
      // listing cannot distinguish a malformed ordinary folder from a DVD.
      if (!Array.isArray(nested?.candidates) || nested.listing?.deletionSafe !== true) return withheld;
      const vob = nested.candidates.find(candidate => candidate?.entry?.kind === 'file'
        && fileParts(candidate.entry.name).extension === '.vob');
      if (vob && !directDiscMember(vob, child)) return withheld;
      if (vob) {
        return discClaim(directory, nativeType, 'Dvd');
      }
      continue;
    }
    if (child?.entry?.kind === 'file' && ordinalIgnoreCase(child.entry.name, 'video_ts.ifo')) {
      if (!directDiscMember(child, directory)) return withheld;
      return discClaim(directory, nativeType, 'Dvd');
    }
  }
  return null;
}

async function nestedDiscVideoType(directory: ResolverCandidate, snapshot: ResolverDirectorySnapshot | null | undefined,
  peekDirectory: PeekResolverDirectory): Promise<DiscType | typeof weakDiscObservation | null> {
  if (!Array.isArray(snapshot?.candidates) || snapshot.listing?.deletionSafe !== true) {
    return weakDiscObservation;
  }
  const children = snapshot.candidates;
  for (const child of children.filter(value => value?.entry?.kind === 'directory'
    && ordinalIgnoreCase(value.entry.name, 'video_ts'))) {
    if (!directDiscMember(child, directory)) return weakDiscObservation;
    const nested = await peekDirectory(child, { forExtras: true });
    if (!Array.isArray(nested?.candidates) || nested.listing?.deletionSafe !== true) {
      return weakDiscObservation;
    }
    const vob = nested.candidates.find(value => value?.entry?.kind === 'file'
      && fileParts(value.entry.name).extension === '.vob');
    if (vob && !directDiscMember(vob, child)) return weakDiscObservation;
    if (vob) return 'Dvd';
  }
  const bluray = children.find(value => value?.entry?.kind === 'directory'
    && ordinalIgnoreCase(value.entry.name, 'bdmv'));
  if (bluray) return directDiscMember(bluray, directory) ? 'BluRay' : weakDiscObservation;
  const dvd = children.find(value => value?.entry?.kind === 'file'
    && ordinalIgnoreCase(value.entry.name, 'video_ts.ifo'));
  if (dvd) return directDiscMember(dvd, directory) ? 'Dvd' : weakDiscObservation;
  return null;
}

async function resolveMultiDiscDirectory(directory: ResolverCandidate, snapshot: ResolverDirectorySnapshot,
  nativeType: string, peekDirectory: PeekResolverDirectory): Promise<VideoClaim | typeof withheld | null> {
  const qualified: ResolverCandidate[] = [];
  const videoTypes: DiscType[] = [];
  const directories = snapshot.candidates.filter(child => child?.entry?.kind === 'directory'
    && !isVideoExtraDirectory(child.entry.name));
  for (const child of directories) {
    const nested = await peekDirectory(child, { forExtras: true });
    const videoType = await nestedDiscVideoType(child, nested, peekDirectory);
    if (videoType === weakDiscObservation) return withheld;
    if (videoType == null) continue;
    qualified.push(child);
    videoTypes.push(videoType);
  }
  if (new Set(videoTypes).size > 1 || qualified.length === 0) return null;
  qualified.sort((left, right) => currentCultureComparer.compare(left.identityPath, right.identityPath));
  const stacks = resolveDirectoryStacks(qualified);
  if (stacks.length !== 1) return null;
  const itemSource = qualified[0], directoryParts = qualified.slice(1);
  return {
    nativeType,
    primary: directory,
    itemSource,
    consumedPaths: [directory, ...qualified],
    traversal: 'none',
    draft: {
      Name: stacks[0].name,
      IsFolder: false,
      MediaType: 'Video',
      SourceType: 'Library',
      columns: { IsInMixedFolder: false },
      data: {
        VideoType: videoTypes[0],
        LocalAlternateVersions: [],
        AdditionalParts: directoryParts.map(value => value.identityPath)
      }
    },
    directoryParts
  };
}

function extraOwner<Candidate extends VideoCandidate>(extra: Candidate, versions: readonly Candidate[]) {
  const api = pathApiFor(extra.identityPath);
  const extraDirectory = api.dirname(extra.identityPath);
  const extraStem = api.basename(extra.identityPath, api.extname(extra.identityPath));
  let selected = versions[0], matchedLength = 0;
  for (const version of versions) {
    const versionApi = pathApiFor(version.identityPath);
    if (!ordinalIgnoreCase(versionApi.dirname(version.identityPath), extraDirectory)) continue;
    const stem = versionApi.basename(version.identityPath, versionApi.extname(version.identityPath));
    if (!stem || !startsWithOrdinalIgnoreCase(extraStem, stem)) continue;
    const remainder = extraStem.slice(stem.length);
    if (!remainder || ![' ', '-', '_', '.'].includes(remainder[0]) || stem.length <= matchedLength) continue;
    selected = version;
    matchedLength = stem.length;
  }
  return selected;
}

export function numberedExtraName(extraTypeValue: number, seen: number, localization?: ExtraLocalization | null) {
  const culture = localization?.serverCulture;
  const key = extraTypeResourceKeys[extraTypeValue];
  const textOptions: { culture?: string; namespace?: string } = { culture };
  const typeName = localization?.text?.(key, textOptions) ?? englishExtraNames[extraTypeValue];
  const formatOptions: { culture?: string; namespace?: string } = { culture };
  return seen === 0 ? typeName
    : localization?.format?.('NameExtraNumbered', [typeName, seen + 1], formatOptions) ?? `${typeName} ${seen + 1}`;
}

function localizedExtraName(extra: MatchedExtraClassification, ownerName: string, counters: Map<number, number>,
  localization?: ExtraLocalization | null) {
  const namedAfterOwner = extra.ruleType === 'Filename'
    || extra.ruleType === 'Suffix' && ordinalIgnoreCase(extra.resolvedName, ownerName);
  if (!namedAfterOwner) return extra.resolvedName;
  const seen = counters.get(extra.extraTypeValue) ?? 0;
  counters.set(extra.extraTypeValue, seen + 1);
  return numberedExtraName(extra.extraTypeValue, seen, localization);
}

function extraDraft(candidate: VideoCandidate, classification: MatchedExtraClassification, name: string,
  isInMixedFolder: boolean): ExtraClaim<VideoCandidate>['draft'] {
  const result: ExtraClaim<VideoCandidate>['draft'] = {
    Name: name,
    IsFolder: false,
    MediaType: classification.nativeType === audioNativeType ? 'Audio' : 'Video',
    SourceType: 'Library',
    columns: { IsInMixedFolder: isInMixedFolder }
  };
  if (classification.resolvedYear != null) result.initialColumns = { ProductionYear: classification.resolvedYear };
  if (classification.nativeType !== audioNativeType) {
    result.data = { ...videoSourceFields(candidate.entry.name, candidate.identityPath), LocalAlternateVersions: [] };
  }
  if (fileParts(candidate.entry.name).extension === '.strm') {
    result.data = { ...result.data, IsShortcut: true };
  }
  return result;
}

function resolvedExtraMetadata(candidate: VideoCandidate, classification: MatchedExtraClassification): MatchedExtraClassification {
  if (classification.nativeType !== audioNativeType) return classification;
  return {
    ...classification,
    resolvedName: fileParts(candidate.entry.name).stem,
    resolvedYear: null
  };
}

export async function collectOwnedExtras<Candidate extends VideoCandidate>(owner: Candidate, versions: readonly Candidate[],
  candidates: readonly Candidate[],
  peekDirectory?: (candidate: Candidate, options: { forExtras: boolean }) => { candidates: readonly Candidate[] } | null | undefined
    | PromiseLike<{ candidates: readonly Candidate[] } | null | undefined>,
  localization?: ExtraLocalization | null, options: ExtraCollectionOptions<Candidate> = {}) {
  const { resolveExtra, ownerIsDirectory = owner.entry.kind === 'directory' } = options;
  if (!ownerIsDirectory) {
    const filename = nativeFileName(owner.identityPath, { windows: pathApiFor(owner.identityPath) === path.win32 });
    const dot = filename.lastIndexOf('.'), extension = dot < 0 ? '' : filename.slice(dot).toLowerCase();
    if (!nativeVideoFileExtensions.has(extension) && !stubExtensions.has(extension)) return { extras: [], scopes: [], consumed: [] };
  }
  const namingOptions = { ownerIsDirectory };
  const discovered: ExtraObservation<Candidate>[] = [];
  const scopes: Candidate[] = [];
  const consumed: Candidate[] = [];
  for (const candidate of candidates) {
    if (candidate.entry.kind === 'file') {
      if (versions.includes(candidate)) continue;
      const classification = resolveVideoExtraCandidate(owner.identityPath, candidate.identityPath, namingOptions);
      if (classification.valid) {
        const value = { candidate, classification: resolvedExtraMetadata(candidate, classification), isInMixedFolder: false, nested: false };
        if (!resolveExtra || await resolveExtra(value)) discovered.push(value);
      }
      continue;
    }
    if (!isVideoExtraDirectory(candidate.entry.name) || typeof peekDirectory !== 'function') continue;
    const snapshot = await peekDirectory(candidate, { forExtras: true });
    if (!Array.isArray(snapshot?.candidates)) continue;
    scopes.push(candidate);
    const files = snapshot.candidates.filter(child => child?.entry?.kind === 'file');
    const isInMixedFolder = files.length > 1;
    for (const child of files) {
      const classification = resolveVideoExtraCandidate(owner.identityPath, child.identityPath, namingOptions);
      if (classification.valid) {
        const value = { candidate: child, classification: resolvedExtraMetadata(child, classification), isInMixedFolder, nested: true };
        if (!resolveExtra || await resolveExtra(value)) discovered.push(value);
      }
    }
  }
  discovered.sort((left, right) => left.candidate.identityPath < right.candidate.identityPath ? -1
    : left.candidate.identityPath > right.candidate.identityPath ? 1 : 0);
  const counters = new Map<number, number>();
  const ownerName = parseMetadataName(fileParts(owner.entry.name).stem).Name;
  const extras = discovered.map(value => ({
    primary: value.candidate,
    nativeType: value.classification.nativeType,
    extraType: value.classification.extraTypeValue,
    owner: value.nested ? owner : extraOwner(value.candidate, versions),
    draft: extraDraft(value.candidate, value.classification,
      localizedExtraName(value.classification, ownerName, counters, localization), value.isInMixedFolder)
  }));
  for (const value of discovered.filter(value => !value.nested)) consumed.push(value.candidate);
  consumed.push(...scopes);
  return { extras, scopes, consumed };
}

function claim(group: VideoGroup, nativeType: string, parseName: boolean, isInMixedFolder: boolean, {
  ownedExtras,
  ownedExtraScopes = [],
  additionalConsumed = []
}: VideoClaimOptions = {}): VideoClaim | null {
  const primaryDraft = draft(group.primary, parseName, isInMixedFolder,
    parseName ? group.name : fileParts(group.primary.entry.name).stem);
  if (!primaryDraft) return null;
  if (group.parts.length) primaryDraft.data.AdditionalParts = group.parts.map(value => value.identityPath);
  primaryDraft.data.LocalAlternateVersions = group.alternates.map(value => value.primary.identityPath);
  const localAlternates = group.alternates.map(alternate => {
    const alternateDraft = draft(alternate.primary, parseName, isInMixedFolder, alternate.name);
    if (alternate.parts.length) {
      if (!alternateDraft) throw new TypeError("Cannot read properties of null (reading 'data')");
      alternateDraft.data.AdditionalParts = alternate.parts.map(value => value.identityPath);
    }
    return { primary: alternate.primary, draft: alternateDraft };
  });
  const ownedParts = [group, ...group.alternates].flatMap(version => version.parts.map(part => {
    const partDraft = draft(part, parseName, isInMixedFolder);
    // Native owned-part conversion from a concrete video subtype to Video
    // copies only five fields; shortcut and placeholder flags are not among them.
    if (nativeType !== videoNativeType) {
      if (!partDraft) throw new TypeError("Cannot read properties of null (reading 'data')");
      delete partDraft.data.IsShortcut;
      delete partDraft.data.IsPlaceHolder;
      delete partDraft.data.IsoType;
    }
    return { primary: part, nativeType: videoNativeType, owner: version.primary, draft: partDraft };
  }));
  const groupedCandidates = [group.primary, ...group.parts,
    ...group.alternates.flatMap(alternate => [alternate.primary, ...alternate.parts])];
  return {
    nativeType,
    primary: group.primary,
    consumedPaths: [...groupedCandidates, ...additionalConsumed],
    traversal: 'none',
    draft: primaryDraft,
    localAlternates,
    ownedParts,
    ...(ownedExtras === undefined ? {} : { ownedExtras, ownedExtraScopes })
  };
}

function collapsedVideoDirectoryClaim(directory: ResolverCandidate, group: VideoGroup, policy: VideoResolutionPolicy,
  { ownedExtras, ownedExtraScopes }: VideoClaimOptions = {}): VideoClaim | null {
  const resolved = claim(group, policy.nativeType, policy.parseName, false, { ownedExtras, ownedExtraScopes });
  if (!resolved) return null;
  return {
    ...resolved,
    // The sibling directory is the scan/replacement anchor. The item itself
    // keeps Jellyfin's nested primary-file identity and file timestamps.
    primary: directory,
    itemSource: group.primary,
    consumedPaths: [directory, ...resolved.consumedPaths],
    draft: { ...resolved.draft, ...(policy.nativeType === movieNativeType ? { Name: directory.entry.name } : {}) }
  };
}

async function classifyClaimSources(value: VideoClaim | null, options: VideoSourceOptions<ResolverCandidate>) {
  if (!value) return value;
  const sources: readonly VideoClaimSource[] = [value, ...value.localAlternates ?? [], ...value.ownedParts ?? [], ...value.ownedExtras ?? []];
  for (const source of sources) {
    if (source.draft?.data?.VideoType !== 'Iso') continue;
    const fields = await resolveVideoSourceFields(source.itemSource ?? source.primary, options);
    // Subtype-to-Video owned-part coercion keeps only the native five fields.
    if (value.nativeType === videoNativeType || !value.ownedParts?.includes(source)) source.draft.data.IsoType = fields.IsoType;
  }
  return value;
}

/**
 * Resolves ordinary video files plus the unambiguous, strongly enumerated
 * video-directory collapse, direct DVD/Blu-ray directories, native file stacks, ordinary
 * same-folder local movie/music-video/episode versions and their direct or convention-folder
 * extras, STRM shortcuts, disc placeholders, ISO images, and strongly observed DVD/Blu-ray directory stacks.
 */
export function createVideoFileResolver({ localization, classifyIso, logger }: VideoResolverOptions = {}) {
  return Object.freeze({
    id: 'builtin-video-files',
    priority: 40,
    productionMediaScope: 'ordinary-movies-homevideos-and-musicvideos',
    nativeTypes: {
      [videoNativeType]: { isFolder: false },
      [movieNativeType]: { isFolder: false },
      [musicVideoNativeType]: { isFolder: false },
      [episodeNativeType]: { isFolder: false },
      [trailerNativeType]: { isFolder: false },
      [audioNativeType]: { isFolder: false }
    },
    async resolveMultiple({ parent, root, collectionContext, available, peekDirectory, getExtraCandidates, resolveExtra,
      deletionSafe = true, signal }: ResolverBatchContext) {
      const untyped = collectionContext?.collectionType === null;
      if (untyped && (mixedVideoParentExcluded(parent, collectionContext) || !deletionSafe
        || hasTvMarker(available))) return null;
      const policy = videoResolutionPolicy(collectionContext, true, parent);
      if (!policy || discStructure(parent, root)) return null;
      if (policy.episodeVersions && (!parent || parent.IsRoot === true || !deletionSafe)) return null;
      const safe = available.filter(candidate => {
        if (!recognizedVideo(candidate)) return false;
        if (!policy.episodeVersions) return true;
        const override = configuredTypeForPath(collectionContext?.contentTypeOverrides ?? [], candidate.identityPath);
        return override == null || override === 'tvshows';
      });
      const groups = resolveVideoGroups(parent, safe, policy.parseName, policy.supportMultiVersion, policy.episodeVersions);
      if (!groups.length) return null;
      const nativeExtraCount = safe.filter(candidate => {
        const { stem, extension } = fileParts(candidate.entry.name);
        return extraVideo(stem, extension) || matchedExtraRule(candidate.identityPath, parent?.Path) != null;
      }).length;
      const mixed = groups.length + nativeExtraCount > 1 || sameId(parent?.Id, root?.Id);
      const results: (VideoClaim | null)[] = [];
      for (const group of groups) {
        const supportsExtras = !policy.episodeVersions || !mixed && Boolean(group.parts.length || group.alternates.length);
        const unambiguousOwner = supportsExtras && groups.length === 1 && !sameId(parent?.Id, root?.Id);
        const extraCandidates = unambiguousOwner && getExtraCandidates ? await getExtraCandidates() : available;
        const extras = !unambiguousOwner ? null : await collectOwnedExtras(group.primary,
          [group.primary, ...group.alternates.map(value => value.primary)], extraCandidates, peekDirectory, localization, {
            resolveExtra, ownerIsDirectory: ['Dvd', 'BluRay'].includes(videoSourceFields(group.primary.entry.name).VideoType)
          });
        results.push(await classifyClaimSources(claim(group, policy.nativeType, policy.parseName, mixed, extras == null ? {} : {
          ownedExtras: extras.extras,
          ownedExtraScopes: extras.scopes,
          additionalConsumed: extras.consumed.filter(candidate => available.includes(candidate))
        }), { classifyIso, logger, signal }));
      }
      const items = results.filter(item => item !== null);
      if (!items.length) return null;
      const consumed = new Set(items.flatMap(item => item.consumedPaths));
      return { items, extraFiles: available.filter(candidate => !consumed.has(candidate)) };
    },
    async resolveFile({ candidate, parent, root, collectionContext, candidates, deletionSafe = true, signal }: ResolverCandidateContext) {
      if (collectionContext?.collectionType === null) {
        if (mixedVideoParentExcluded(parent, collectionContext) || discStructure(parent, root)) return null;
        if (isPotentialVideoExtraCandidate(candidate)) return deletionSafe ? null : withheld;
        const video = resolveOrdinaryVideoFile(candidate);
        if (!video || video.ExtraType != null) return null;
        if (!deletionSafe) return withheld;
        return classifyClaimSources(claim({ primary: candidate, parts: [], alternates: [], name: video.Name },
          videoNativeType, false, true), { classifyIso, logger, signal });
      }
      const policy = videoResolutionPolicy(collectionContext);
      if (!policy) return null;
      // Native single-file resolution declines extras. Without an owning
      // family they remain unclaimed files, not an unsupported sibling batch.
      if (isPotentialVideoExtraCandidate(candidate)) return deletionSafe ? null : withheld;
      if (!policy.supportMultiVersion) return null;
      const groups = resolveVideoGroups(parent, candidates, policy.parseName, true);
      return groups.some(group => group.alternates.some(alternate => alternate.primary === candidate
        || alternate.parts.includes(candidate)) || group.parts.includes(candidate))
        ? withheld : null;
    },
    async resolveDirectory({ candidate, parent, root, collectionContext, peekDirectory, getExtraCandidates,
      resolveExtra, signal }: ResolverCandidateContext) {
      const untyped = collectionContext?.collectionType === null;
      if (untyped && (!parent || mixedVideoParentExcluded(parent, collectionContext))) return null;
      const policy = videoResolutionPolicy(collectionContext);
      if (!policy) return null;
      if (isVideoExtraDirectory(candidate.entry.name) && !sameId(parent?.Id, root?.Id)) return withheld;
      if (typeof peekDirectory !== 'function') return withheld;
      const snapshot = await peekDirectory(candidate);
      // A weak or malformed peek cannot prove that this is an ordinary folder.
      // Withhold it so Folder fallback cannot persist a type decision that a
      // later strong snapshot would need to reclassify.
      if (!Array.isArray(snapshot?.candidates) || snapshot.listing?.deletionSafe !== true) return withheld;
      const disc = await resolveDirectDiscDirectory(candidate, snapshot, policy.nativeType, peekDirectory);
      if (disc) return disc;
      const directDirectories = snapshot.candidates.filter(child => child?.entry?.kind === 'directory'
        && !isVideoExtraDirectory(child.entry.name));
      const groups = untyped && hasTvMarker(snapshot.candidates) ? []
        : resolveVideoGroups({ Path: candidate.identityPath }, snapshot.candidates, policy.parseName, true);
      if (!policy.collapseDirectory) {
        if (groups.length) return null;
        return await resolveMultiDiscDirectory(candidate, snapshot, policy.nativeType, peekDirectory);
      }
      if (directDirectories.length === 0 && groups.length === 1) {
        const [group] = groups;
        const extraCandidates = getExtraCandidates ? await getExtraCandidates(candidate) : snapshot.candidates;
        const extras = await collectOwnedExtras(group.primary, [group.primary, ...group.alternates.map(value => value.primary)],
          extraCandidates, peekDirectory, localization, {
            resolveExtra, ownerIsDirectory: ['Dvd', 'BluRay'].includes(videoSourceFields(group.primary.entry.name).VideoType)
          });
        return classifyClaimSources(collapsedVideoDirectoryClaim(candidate, group, policy, {
          ownedExtras: extras.extras,
          ownedExtraScopes: extras.scopes
        }), { classifyIso, logger, signal });
      }
      if (groups.length) return null;
      const multiDisc = await resolveMultiDiscDirectory(candidate, snapshot, policy.nativeType, peekDirectory);
      if (multiDisc) return multiDisc;
      return null;
    }
  });
}
