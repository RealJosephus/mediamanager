import { BindingError, guidValue, member, type ParsedRequestBody } from './binding.js';
import { cloneNativeValue } from '../core/json.js';
import { selectDefaultTracks } from '../library/media-streams.js';
import { userDataCopyOptions } from '../users/user-data-copy.js';
import { embyUserFields, skipModes, type EmbyPreferences } from '../users/emby-preferences.js';
import type { UserService } from '../users/user-service.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { SegmentReader } from './media-segment-routes.js';

const isObject = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value);

export function embyCreationTemplate(input: ParsedRequestBody) {
  const source = guidValue(member(input, 'CopyFromUserId') ?? undefined, 'CopyFromUserId');
  const value = member(input, 'UserCopyOptions');
  // The new-user form uses enum names, while the copy dialog returns
  // lowercase identifiers. Accept both representations on creation only.
  const raw = typeof value === 'string' ? value.split(',').filter(Boolean) : value ?? [];
  const invalid = () => new BindingError('UserCopyOptions', 'Invalid user copy options.');
  if (!Array.isArray(raw) || (!source && raw.length)) throw invalid();
  const options = raw.map((entry: unknown) => {
    if (typeof entry !== 'string') throw invalid();
    const option = entry.trim().toLowerCase();
    if (!userDataCopyOptions.some(choice => choice.Id === option)) throw invalid();
    return option;
  });
  return source ? { source, policy: options.includes('userpolicy'), configuration: options.includes('userconfiguration'),
    data: options.includes('userdata') } : undefined;
}

// Emby Web reads the selected audio lyric from the source's subtitle index.
// Keep native type 5 in storage and out of video subtitle negotiation.
function audioTracks(value: Record<string, unknown>, selected?: unknown) {
  if (!Array.isArray(value.MediaStreams)) return value;
  const lyrics = value.MediaStreams.filter(isObject).filter(track => track.Type === 'Lyric' &&
    typeof track.Index === 'number' && Number.isSafeInteger(track.Index) && track.Index >= 0);
  if (!lyrics.length || value.MediaStreams.some(track => isObject(track) && track.Type === 'Video')) return value;
  const projected = cloneNativeValue(value);
  const streams = projected.MediaStreams;
  if (!Array.isArray(streams)) return value;
  for (const track of streams) {
    if (!isObject(track) || track.Type !== 'Lyric') continue;
    track.Type = 'Subtitle';
    track.IsExternal = true;
    track.IsTextSubtitleStream = true;
    track.SupportsExternalStream = true;
    const format = typeof track.Path === 'string' && /\.(e?lrc|txt)$/iu.exec(track.Path);
    if (format) track.Codec = format[1]!.toLowerCase();
    else if (!track.Codec) track.Codec = 'lrc';
  }
  const preferred = selected ?? value.DefaultSubtitleStreamIndex;
  projected.DefaultSubtitleStreamIndex = selected === -1 ? -1
    : lyrics.find(track => track.Index === preferred)?.Index ?? lyrics.find(track => track.IsDefault)?.Index ?? lyrics[0].Index;
  return projected;
}

type Viewer = Pick<UserSnapshot, 'SubtitleLanguagePreference' | 'playbackPreferences'>;

// The Emby player can temporarily replace Off or a forced-only track after
// a skip. The full dialogue track is independent of remembered selection.
// Work on copies so scoring this alternative cannot change the playback plan.
function rewindSource(source: Record<string, unknown>, viewer?: Viewer | null) {
  const preferences = viewer?.playbackPreferences;
  if (!preferences?.showSubtitlesOnSkipBack || source.IsInfiniteStream || !Array.isArray(source.MediaStreams)) return source;
  const streams = source.MediaStreams.filter(isObject);
  if (!streams.some(stream => stream.Type === 'Video')) return source;
  const subtitles = streams.filter(stream => stream.Type === 'Subtitle');
  const counts = new Map<number, number>();
  for (const { Index } of subtitles) {
    if (typeof Index === 'number' && Number.isSafeInteger(Index) && Index >= 0)
      counts.set(Index, (counts.get(Index) ?? 0) + 1);
  }
  const alternative: Parameters<typeof selectDefaultTracks>[0] = {
    MediaStreams: subtitles.flatMap(track => {
      if (track.IsForced || track.DeliveryMethod === 'Encode' || typeof track.Index !== 'number'
        || counts.get(track.Index) !== 1) return [];
      return [{ Type: 'Subtitle', Index: track.Index, IsExternal: !!track.IsExternal, IsDefault: !!track.IsDefault,
        IsHearingImpaired: !!track.IsHearingImpaired, Language: typeof track.Language === 'string' ? track.Language : null }];
    }),
  };
  selectDefaultTracks(alternative, { MediaType: 'Video' }, { SubtitleMode: 'Always',
    SubtitleLanguagePreference: viewer?.SubtitleLanguagePreference, playbackPreferences: preferences });
  const index = alternative.DefaultSubtitleStreamIndex;
  return index == null ? source : { ...source, FullSubtitleStreamIndex: index };
}

interface AttachmentAccess { item: string; token: string }

// Emby Web reads ASS fonts from Attachment streams and appends their
// delivery paths to its server address. The native attachment collection
// remains credential-free, including for metadata and administrative reads.
function attachmentStreams(source: Record<string, unknown>, access?: AttachmentAccess) {
  if (!access || !access.token || !/^[a-f\d]{32}$/iu.test(access.item)
    || typeof source.Id !== 'string' || !/^[a-f\d]{32}$/iu.test(source.Id)
    || source.LiveStreamId || source.IsInfiniteStream || !Array.isArray(source.MediaAttachments)
    || !Array.isArray(source.MediaStreams) || !source.MediaStreams.some(row => isObject(row) && row.Type === 'Video')) return source;
  const entries = source.MediaAttachments.filter(isObject);
  const counts = new Map<number, number>();
  for (const { Index } of entries) {
    if (typeof Index === 'number') counts.set(Index, (counts.get(Index) ?? 0) + 1);
  }
  const fonts = [];
  for (const { Index, FileName, Codec, MimeType } of entries) {
    if (typeof Index !== 'number' || !Number.isSafeInteger(Index) || Index < 0 || counts.get(Index) !== 1) continue;
    const name = typeof FileName === 'string' ? FileName.split(/[\\/]/u).at(-1)?.trim() : undefined;
    if (!name || name.length > 512 || /[\x00-\x1f\x7f]/u.test(name)) continue;
    const codec = typeof Codec === 'string' && Codec ? Codec.toLowerCase() : /\.(tt[fc]|ot[fc])$/iu.exec(name)?.[1]?.toLowerCase();
    if (!codec || !/^(?:tt[fc]|ot[fc])$/u.test(codec)) continue;
    const path = `/Videos/${access.item}/${source.Id}/Attachments/${Index}/Stream`;
    fonts.push({ Type: 'Attachment', Index, Codec: codec.startsWith('ot') ? 'otf' : 'ttf', DisplayTitle: name, MimeType,
      IsExternal: false, DeliveryUrl: path + '?api_key=' + encodeURIComponent(access.token) });
  }
  return fonts.length ? { ...source, MediaStreams: [...source.MediaStreams, ...fonts] } : source;
}

export function embyPlaybackSources(value: unknown, selected?: unknown, viewer?: Viewer | null, access?: AttachmentAccess): unknown {
  if (!isObject(value) || !Array.isArray(value.MediaSources)) return value;
  const sources = value.MediaSources;
  const projected = sources.map(source => isObject(source) ? attachmentStreams(rewindSource(audioTracks(source, selected), viewer), access) : source);
  if (projected.every((source, i) => source === sources[i])) return value;
  return { ...value, MediaSources: projected };
}

export function embyLibraryItem(value: unknown): unknown {
  if (isObject(value) && value.IsFolder === true && value.MediaType === 'Unknown') {
    // The Emby catalog omits the placeholder media kind on containers.
    // Keep an explicit media kind, including a playable folder's audio.
    const { MediaType: _unknown, ...folder } = value;
    value = folder;
  }
  if (isObject(value) && value.Type === 'Program' && value.IsSeries === true && !value.IsRepeat) {
    return { ...value, IsNew: true };
  }
  if (isObject(value) && value.Type === 'TvChannel' && isObject(value.CurrentProgram)) {
    return { ...value, CurrentProgram: embyLibraryItem(value.CurrentProgram) };
  }
  if (isObject(value) && value.Type === 'Episode' && value.ParentIndexNumber === 0) {
    const { AirsBeforeSeasonNumber, AirsAfterSeasonNumber, AirsBeforeEpisodeNumber, ...episode } = value;
    const season = AirsAfterSeasonNumber ?? AirsBeforeSeasonNumber;
    return { ...episode, ...(season != null && { SortParentIndexNumber: season }),
      ...(AirsBeforeEpisodeNumber != null && AirsAfterSeasonNumber == null && { SortIndexNumber: AirsBeforeEpisodeNumber }) };
  }
  if (isObject(value) && (value.Type === 'Audio' || value.Type === 'AudioBook')) {
    const audio = value.Type === 'AudioBook' ? { ...value, Type: 'Audio', SupportsResume: true } : value;
    return embyPlaybackSources(audioTracks(audio));
  }
  if (!isObject(value) || (value.Type !== 'CollectionFolder' && value.Type !== 'UserView')) return value;
  const kind = String(value.CollectionType ?? '').toLowerCase();
  let Subviews: string[];
  switch (kind) {
    case 'livetv': Subviews = ['folders']; break;
    case 'movies': Subviews = ['movies', 'collections', 'genres', 'tags', 'folders']; break;
    case 'tvshows': Subviews = ['series', 'suggestions', 'upcoming', 'favorites', 'genres', 'studios', 'episodes', 'folders']; break;
    case 'music': case 'audiobooks': Subviews = ['albums', 'albumartists', 'artists', 'playlists', 'songs', 'genres', 'folders']; break;
    case 'books': Subviews = ['books', 'collections', 'genres', 'tags', 'folders']; break;
    case 'photos': Subviews = ['photos', 'videos', 'folders']; break;
    case '': case 'mixed': Subviews = ['movies', 'series', 'videos', 'genres', 'tags', 'folders']; break;
    default: Subviews = ['videos', 'folders']; break;
  }
  return { ...value, Subviews };
}

export function embyLibraryPage(value: unknown, channelFallbackOnly = false) {
  if (!isObject(value) || !Array.isArray(value.Items)) return value;
  return { ...value, Items: value.Items.map(item => {
    const projected = embyLibraryItem(item);
    if (channelFallbackOnly && isObject(projected) && projected.Type === 'Program'
      && isObject(projected.ImageTags) && projected.ImageTags.Primary) {
      const { ChannelPrimaryImageTag: _channel, ...program } = projected;
      return program;
    }
    return projected;
  }) };
}

export function embyNamedPage(value: unknown) {
  if (!isObject(value) || !Array.isArray(value.Items)) return value;
  const Items = value.Items.map(item => {
    if (!isObject(item)) return item;
    const { LocationType, ImageBlurHashes, MediaType, ...fields } = item;
    if (MediaType && MediaType !== 'Unknown') fields.MediaType = MediaType;
    return fields;
  });
  return { Items, TotalRecordCount: Items.length || !value.StartIndex ? value.TotalRecordCount : 0 };
}

export function embyThemeMedia(value: unknown) {
  const project = (page: unknown) => {
    if (!isObject(page) || !Array.isArray(page.Items)) throw new TypeError('Expected a theme media page.');
    return { OwnerId: page.OwnerId === '0'.repeat(32) ? 0 : page.OwnerId,
      Items: page.Items.map(embyLibraryItem), TotalRecordCount: page.TotalRecordCount };
  };
  if (!isObject(value) || !Object.hasOwn(value, 'ThemeSongsResult')) return project(value);
  return { ThemeVideosResult: project(value.ThemeVideosResult), ThemeSongsResult: project(value.ThemeSongsResult),
    SoundtrackSongsResult: project(value.SoundtrackSongsResult) };
}

const ticks = (value: unknown) => typeof value === 'bigint' ? value
  : typeof value === 'number' && Number.isSafeInteger(value) ? BigInt(value) : undefined;

// Emby Web reads timed boundaries from Chapters. Use the same user and
// provider selection as /MediaSegments, including disabled library providers.
export async function embyItemDetail(value: unknown, segments: SegmentReader | undefined,
  user: UserSnapshot | null, signal: AbortSignal) {
  if (!segments || !isObject(value) || typeof value.Id !== 'string' || !Array.isArray(value.MediaSources)
    || !value.MediaSources.some(source => isObject(source) && source.HasSegments === true)) return embyLibraryItem(value);
  const chapters: { time: bigint; chapter: unknown }[] = [];
  if (Array.isArray(value.Chapters)) for (const chapter of value.Chapters) {
    chapters.push({ time: isObject(chapter) ? ticks(chapter.StartPositionTicks) ?? 0n : 0n, chapter });
  }
  const initial = chapters.length;
  await segments.read(value.Id, { user, signal, includeSegmentTypes: [1, 4, 5], async consume(_metadata, pages) {
    for await (const page of pages) for (const row of page) {
      if (!isObject(row)) continue;
      const marker = row.Type === 'Intro' ? 'Intro' : row.Type === 'Outro' ? 'Credits' : row.Type === 'Commercial' ? 'Commercials' : null;
      const start = ticks(row.StartTicks), end = ticks(row.EndTicks);
      if (!marker || start == null || start < 0n || end == null || end <= start) continue;
      chapters.push({ time: start, chapter: { StartPositionTicks: start, MarkerType: marker + 'Start' } },
        { time: end, chapter: { StartPositionTicks: end, MarkerType: marker + 'End' } });
    }
  } });
  if (chapters.length === initial) return embyLibraryItem(value);
  const firstScene = initial ? chapters[0] : undefined;
  chapters.sort((a, b) => a.time < b.time ? -1 : a.time > b.time ? 1 : 0);
  // The Emby Web movie page inspects the first image before filtering out markers.
  // A cue earlier than the first scene must not hide a populated carousel.
  if (firstScene && firstScene !== chapters[0] && isObject(firstScene.chapter) && firstScene.chapter.ImageTag) {
    chapters.splice(chapters.indexOf(firstScene), 1);
    chapters.unshift(firstScene);
  }
  return embyLibraryItem({ ...value, Chapters: chapters.map(entry => entry.chapter) });
}

export async function embyUserResponse(value: unknown, users: Pick<UserService, 'embyPreferences'>) {
  if (!isObject(value)) return value;
  const user = isObject(value.User) ? value.User : value;
  if (!isObject(user.Configuration) || typeof user.Id !== 'string') return value;
  const dto = embyUserFields({ ...user, Configuration: user.Configuration }, await users.embyPreferences(user.Id));
  return user === value ? dto : { ...value, User: dto };
}

export function embyPreferencePatch(input: object, common: object, partial: boolean) {
  const fields = new Set(Object.keys(common).map(key => key.toLowerCase()));
  const patch: Partial<EmbyPreferences> = {};
  for (const [key, value] of Object.entries(input)) {
    const name = key.toLowerCase();
    if (name === 'introskipmode') {
      const mode = value == null ? 'None' : skipModes.find(item => item === value);
      if (!mode) throw new BindingError(key, 'Invalid intro skip mode.');
      patch.IntroSkipMode = mode;
    } else if (name === 'showsubtitlesonskipback') {
      if (value != null && typeof value !== 'boolean') throw new BindingError(key, 'Expected a boolean.');
      patch.ShowSubtitlesOnSkipBack = value ?? false;
    } else if (name === 'resumerewindseconds') {
      const seconds = value == null ? 0 : typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value;
      if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 0 || seconds > 2147483647) {
        throw new BindingError(key, 'Expected non-negative seconds.');
      }
      patch.ResumeRewindSeconds = seconds;
    } else if (partial && !fields.has(name)) throw new BindingError(key, 'Unsupported configuration field.');
  }
  return patch;
}

export function embyAccountPreferences(input: ParsedRequestBody) {
  const config = member(input, 'Configuration');
  return isObject(config) ? embyPreferencePatch(config, {}, false) : undefined;
}
