import { clrTrim, clrWhitespaceCharacters } from '@mediamanager/plugin-sdk/metadata/whitespace';
import { randomUUID } from 'node:crypto';
import { networkXmlSpool, validateXmlSpoolRoot } from '@mediamanager/plugin-sdk/metadata/local-xml-sinks';
import { nativeTextSql } from '@mediamanager/plugin-sdk/database/native-text-sql';
import { decodeNativeTextBytes } from '@mediamanager/plugin-sdk/database/native-text';
import { quoteIdentifier as q } from '@mediamanager/plugin-sdk/database/model';
import { resolvePostgresSearchCollation, releasePostgresSearchCollation } from '@mediamanager/plugin-sdk/library/postgres-search-provider';
import { escapeXml } from '@mediamanager/plugin-sdk/core/xml';
import { isXmlLocalName } from '@mediamanager/plugin-sdk/core/xml-stream';
import { readNfoSaveXml, writeNfoXmlNode } from './partial-xml.js';
import type { NfoSaveDocument } from './partial-xml.js';
import { configuredNfoUserId, defaultNfoConfiguration } from './configuration.js';
import type { ReadNfoConfiguration } from './configuration.js';
import { formatInvariantDate } from '@mediamanager/plugin-sdk/core/invariant-date-format';
import { nativeGuid } from '@mediamanager/plugin-sdk/users/native';
import type { NativeTextCell } from '../../src/database/native-text.js';
import type { MetadataChildSequence } from '../../src/library/metadata-child-sequence.js';
import type { MediaStreamProjection } from '../../src/library/media-streams.js';
import type { UserDataValues } from '../../src/sessions/user-data-contracts.js';
import type { StorageFileSystem } from '../../src/storage/files.js';
import type { ExactInteger } from '../../src/storage/range.js';
import type { NfoItem, NfoPerson } from './types.js';

type SaveList = 'ProductionLocations' | 'Genres' | 'Studios' | 'Tags' | 'Artists';
export type NfoSaveItem = Omit<NfoItem, SaveList | 'RunTimeTicks' | 'RemoteTrailers' | 'LockedFields'> & Partial<Record<SaveList, readonly (string | null)[] | null>> & {
  RunTimeTicks?: ExactInteger | null;
  LockedFields?: readonly (string | number)[] | null;
  RemoteTrailers?: readonly { Url?: string | null }[] | null;
};

type SpoolFileSystem = Pick<StorageFileSystem, 'lstat' | 'realpath' | 'stat' | 'mkdtemp' | 'open' | 'unlink' | 'rmdir'>
  & Partial<Pick<StorageFileSystem, 'retainDirectory'>>;
type NfoSavedUserData = Partial<Pick<UserDataValues, 'IsFavorite' | 'Rating' | 'PlayCount' | 'Played' | 'LastPlayedDate' | 'PlaybackPositionTicks'>>;

type NfoMediaStream = Pick<MediaStreamProjection, 'Type' | 'Codec' | 'CodecTag' | 'BitRate' | 'Width' | 'Height'
  | 'AspectRatio' | 'ReferenceFrameRate' | 'Language' | 'IsInterlaced' | 'Channels' | 'SampleRate' | 'IsDefault'
  | 'IsForced' | 'IsOriginal'>;

type MemberSequence = Pick<MetadataChildSequence, 'aggregationSession' | 'close'>;

type NfoMemberProducer = () => MemberSequence | PromiseLike<MemberSequence>;

interface MemberRow {
  position: ExactInteger;
  Name: NativeTextCell | null;
  ParentIndexNumber: number | null;
  IndexNumber: number | null;
  RunTimeTicks: ExactInteger | null;
  ProductionYear: number | null;
}

export interface NfoSaveOptions {
  fileSystem?: SpoolFileSystem;
  spoolRoot?: string | null;
  getConfiguration?: ReadNfoConfiguration;
  existingXml?: string | null;
  existingDocument?: NfoSaveDocument | null;
  existingPath?: string | null;
  logger?: { error(error: unknown, message: string): unknown };
  people?: readonly Omit<NfoPerson, 'ProviderIds'>[];
  getPeople?(item: NfoSaveItem): readonly Omit<NfoPerson, 'ProviderIds'>[] | PromiseLike<readonly Omit<NfoPerson, 'ProviderIds'>[]>;
  userData?: NfoSavedUserData | null;
  getUserData?(item: NfoSaveItem, userId: string): NfoSavedUserData | null | undefined | PromiseLike<NfoSavedUserData | null | undefined>;
  images?: readonly { Type: string | number; Path: string }[];
  tracks?: NfoMemberProducer | readonly [] | null;
  albums?: NfoMemberProducer | readonly [] | null;
  mediaStreams?: readonly NfoMediaStream[];
  substituteImagePath?(value: string | null | undefined): unknown;
  newLine?: string;
}

interface PreparedNfo {
  size: ExactInteger;
  stream(): AsyncGenerator<Buffer>;
  close(): Promise<void>;
}

const commonTags = new Set('plot customrating lockdata dateadded title rating year sorttitle mpaa aspectratio collectionnumber tmdbid rottentomatoesid language tvcomid tagline studio genre tag runtime actor criticrating fileinfo director writer trailer premiered releasedate outline id credits originaltitle originallanguage watched playcount lastplayed art resume biography formed review style imdbid imdb_id country audiodbalbumid audiodbartistid enddate lockedfields zap2itid tvrageid musicbrainzartistid musicbrainzalbumartistid musicbrainzalbumid musicbrainzreleasegroupid tvdbid collectionitem isuserfavorite userrating countrycode'.split(' '));
const rootNames: Readonly<Record<string, string | undefined>> = { Movie: 'movie', Video: 'movie', MusicVideo: 'musicvideo', Series: 'tvshow', Season: 'season', Episode: 'episodedetails', MusicAlbum: 'album', MusicArtist: 'artist' };
const customTags: Readonly<Record<string, readonly string[]>> = { Movie: ['album', 'artist', 'set', 'id'], Video: ['album', 'artist', 'set', 'id'], MusicVideo: ['album', 'artist', 'set', 'id'], Series: ['id', 'episodeguide', 'season', 'episode', 'status', 'displayorder'], Season: ['seasonnumber'], Episode: ['aired', 'season', 'episode', 'episodenumberend', 'airsafter_season', 'airsbefore_episode', 'airsbefore_season', 'displayseason', 'displayepisode', 'showtitle'], MusicAlbum: ['track', 'artist', 'albumartist'], MusicArtist: ['album', 'disbanded'] };
const videoFormats: Readonly<Record<string, string | undefined>> = { FullSideBySide: 'FSBS', FullTopAndBottom: 'FTAB', HalfSideBySide: 'HSBS', HalfTopAndBottom: 'HTAB', MVC: 'MVC' };
const sorted = (values: readonly unknown[] | null | undefined) => (values ?? []).map((value) => clrTrim(String(value ?? ''))).sort();

function roundMinutes(ticks: ExactInteger): bigint {
  const n = BigInt(ticks); const denominator = 600000000n; const quotient = n / denominator; const remainder = n % denominator;
  const absolute = remainder < 0n ? -remainder : remainder;
  return absolute * 2n > denominator || absolute * 2n === denominator && quotient % 2n !== 0n ? quotient + (n < 0n ? -1n : 1n) : quotient;
}

export async function serializeNfo(item: NfoSaveItem, {fileSystem, spoolRoot, getConfiguration = defaultNfoConfiguration, existingXml, existingDocument, existingPath, logger = { error() {} }, people = [], getPeople, userData, getUserData = async () => userData, images = [], tracks, albums, mediaStreams = [], substituteImagePath = value => value, newLine = '\r\n' }: NfoSaveOptions = {}): Promise<PreparedNfo> {
  const root = rootNames[item.Type];
  if (!root) throw new TypeError(`Unsupported NFO saver type: ${item.Type}`);
  const validatedRoot = await validateXmlSpoolRoot(spoolRoot, fileSystem);
  if (!fileSystem) throw new TypeError('NFO saving requires a filesystem for its state spool.');
  const spool = await networkXmlSpool(validatedRoot, fileSystem);
  const lines={push(...values: string[]){for(const value of values){spool.writeTextSync(newLine);spool.writeTextSync(value);}}};
  try {
  const options = getConfiguration();
  spool.writeTextSync('﻿<?xml version="1.0" encoding="utf-8" standalone="yes"?>'+newLine+'<'+root+'>');
  if(getPeople)people=await getPeople(item);
  const used = new Set([...commonTags, ...customTags[item.Type]]);
  const element = (name: string, value: unknown, level = 1) => { if (value != null) lines.push('  '.repeat(level) + (String(value) === '' ? `<${name} />` : `<${name}>${escapeXml(value)}</${name}>`)); };
  const optional = (name: string, value: unknown, level?: number) => { if (value != null && String(value).trim()) element(name, value, level); };
  const group = (name: string, operation: () => void) => { lines.push(`  <${name}>`); operation(); lines.push(`  </${name}>`); };
  const date = (value: unknown, format = options.ReleaseDateFormat) => formatInvariantDate(value, format);
  const stamp = (value: unknown) => String(value ?? '0001-01-01T00:00:00').replace('T', ' ').slice(0, 19);
  const isMusic = ['MusicArtist', 'MusicAlbum'].includes(item.Type);
  const isVideo = ['Movie', 'Video', 'MusicVideo', 'Episode'].includes(item.Type);
  const overview = (item.Overview ?? '').replace(/<[\s\S]*?>/g, '').trim().replaceAll('&quot;', "'");
  element(item.Type === 'MusicArtist' ? 'biography' : item.Type === 'MusicAlbum' ? 'review' : 'plot', overview);
  if (!isVideo) element('outline', overview);
  optional('customrating', item.CustomRating); element('lockdata', item.IsLocked === true); if (item.LockedFields?.length) element('lockedfields', item.LockedFields.join('|'));
  element('dateadded', stamp(item.DateCreated)); element('title', item.Name ?? ''); optional('originaltitle', item.OriginalTitle); optional('originallanguage', item.OriginalLanguage);
  for (const [type, tags] of [['Director', ['director']], ['Writer', ['writer', 'credits']]] as const) {
    const credits = people.flatMap(person => {
      const name = person.Type === type && person.Name?.trim();
      return name ? [[name.toLowerCase(), name] as const] : [];
    });
    const names = [...new Map(credits).values()].sort();
    for (const tag of tags) for (const name of names) element(tag, name);
  }
  for (const trailer of [...(item.RemoteTrailers ?? [])].sort((a, b) => (a.Url ?? '').localeCompare(b.Url ?? ''))) element('trailer', trailer.Url?.replace(/https:\/\/www.youtube.com\/watch\?v=/gi, 'plugin://plugin.video.youtube/play/?video_id='));
  element('rating', item.CommunityRating); element('year', item.ProductionYear); optional('sorttitle', item.ForcedSortName); optional('mpaa', item.OfficialRating); optional('aspectratio', item.AspectRatio);
  const idTags = { TmdbCollection: 'collectionnumber', Imdb: item.Type === 'Series' ? 'imdb_id' : 'imdbid', ...(item.Type === 'Series' ? {} : { Tvdb: 'tvdbid' }), Tmdb: 'tmdbid' };
  const written = new Set<string>();
  const providerIds: Readonly<Record<string, unknown>> = Object(item.ProviderIds);
  for (const [id, tag] of Object.entries(idTags)) if (providerIds[id]) { element(tag, providerIds[id]); written.add(id); }
  optional('language', item.PreferredMetadataLanguage); optional('countrycode', item.PreferredMetadataCountryCode);
  if (item.PremiereDate && item.Type !== 'Episode') {
    if (item.Type === 'MusicArtist') element('formed', date(item.PremiereDate));
    else { element('premiered', date(item.PremiereDate)); element('releasedate', date(item.PremiereDate)); }
  }
  if (item.EndDate && item.Type !== 'Episode') element('enddate', date(item.EndDate));
  element('criticrating', item.CriticRating); optional('displayorder', item.DisplayOrder);
  if (item.RunTimeTicks != null) element('runtime', roundMinutes(item.RunTimeTicks));
  optional('tagline', item.Tagline);
  for (const [field, tag] of [['ProductionLocations', 'country'], ['Genres', 'genre'], ['Studios', 'studio'], ['Tags', isMusic ? 'style' : 'tag']] as const) for (const value of sorted(item[field])) element(tag, value);
  const remainingIds = ['AudioDbArtist', 'AudioDbAlbum', 'Zap2It', 'MusicBrainzAlbum', 'MusicBrainzAlbumArtist', 'MusicBrainzArtist', 'MusicBrainzReleaseGroup', 'TvRage', ...Object.keys(item.ProviderIds ?? {}).sort()];
  for (const key of remainingIds) if (!written.has(key) && providerIds[key]) {
    const tag = key.toLowerCase() + 'id'; written.add(key); used.add(tag);
    if (isXmlLocalName(tag)) element(tag, providerIds[key]);
  }
  if (options.SaveImagePathsInNfo) {
    const primary = images.find((image) => image.Type === 'Primary');
    const backdrops = images.filter((image) => image.Type === 'Backdrop').sort((a, b) => a.Path.localeCompare(b.Path));
    if (!primary && !backdrops.length) element('art', '');
    else group('art', () => {
      if (primary) element('poster', substituteImagePath(primary.Path), 2);
      for (const image of backdrops) element('fanart', substituteImagePath(image.Path), 2);
    });
  }
  if (clrTrim(configuredNfoUserId(options.UserId))) {
    let userId;
    try { userId = nativeGuid(options.UserId); }
    catch (cause) { throw new Error('NFO user data configuration is invalid.', { cause }); }
    const data = await getUserData(item, userId);
    if (!item.IsFolder && data) {
      element('isuserfavorite', data.IsFavorite === true); element('userrating', data.Rating); element('playcount', data.PlayCount ?? 0); element('watched', data.Played === true);
      if (data.LastPlayedDate) element('lastplayed', stamp(data.LastPlayedDate));
      group('resume', () => { element('position', Number(data.PlaybackPositionTicks ?? 0n) / 10000000, 2); element('total', Number(item.RunTimeTicks ?? 0n) / 10000000, 2); });
    }
  }
  if (!isMusic) for (const person of [...people].sort((a, b) => (a.SortOrder ?? 0) - (b.SortOrder ?? 0) || (a.Name ?? '').localeCompare(b.Name ?? ''))) {
    if (person.Type === 'Director' || person.Type === 'Writer') continue;
    group('actor', () => { optional('name', person.Name, 2); optional('role', person.Role, 2); if (person.Type && person.Type !== 'Unknown') element('type', person.Type, 2); element('sortorder', person.SortOrder, 2); if (options.SaveImagePathsInNfo) optional('thumb', substituteImagePath(person.ImagePath), 2); });
  }
  if (['Movie', 'Video', 'MusicVideo'].includes(item.Type)) {
    optional('id', providerIds.Imdb);
    if (item.Type === 'Movie' && item.TmdbCollectionName) group('set', () => element('name', item.TmdbCollectionName, 2));
    if (item.Type === 'MusicVideo') { for (const artist of sorted(item.Artists)) element('artist', artist); optional('album', item.Album); }
  }
  if (item.Type === 'Series') {
    const tvdb = providerIds.Tvdb;
    if (tvdb) { element('id', tvdb); lines.push(`  <episodeguide>`, `    <url cache="${escapeXml(tvdb)}.xml">http://www.thetvdb.com/api/1D62F2F90030C444/series/${escapeXml(tvdb)}/all/${escapeXml(item.PreferredMetadataLanguage || 'en')}.zip</url>`, '  </episodeguide>'); }
    element('season', -1); element('episode', -1); element('status', item.Status);
  }
  if (item.Type === 'Season') element('seasonnumber', item.IndexNumber);
  if (item.Type === 'Episode') {
    element('showtitle', item.SeriesName ?? ''); element('episode', item.IndexNumber); element('episodenumberend', item.IndexNumberEnd); element('season', item.ParentIndexNumber);
    if (item.PremiereDate) element('aired', date(item.PremiereDate, getConfiguration().ReleaseDateFormat));
    if (item.ParentIndexNumber == null || item.ParentIndexNumber === 0) for (const [tag, value] of [['airsafter_season', item.AirsAfterSeasonNumber], ['airsbefore_episode', item.AirsBeforeEpisodeNumber], ['airsbefore_season', item.AirsBeforeSeasonNumber], ['displayepisode', item.AirsBeforeEpisodeNumber], ['displayseason', item.AiredSeasonNumber]] as const) if (value !== -1) element(tag, value);
  }
  if (item.Type === 'MusicAlbum') {
    for (const artist of sorted(item.Artists)) element('artist', artist); for (const artist of sorted(item.AlbumArtists)) element('albumartist', artist);
    await writeChildren(tracks,'tracks',track=>group('track',()=>{
      if(track.ParentIndexNumber)element('disc',track.ParentIndexNumber,2);if(track.IndexNumber)element('position',track.IndexNumber,2);if(track.Name!=null&&track.Name!=='')element('title',track.Name,2);
      if(track.RunTimeTicks!=null){const seconds=BigInt(track.RunTimeTicks)/10000000n;element('duration',`${String(seconds/60n%60n).padStart(2,'0')}:${String(seconds%60n).padStart(2,'0')}`,2);}
    }));
  }
  if (item.Type === 'MusicArtist') {
    if (item.EndDate) element('disbanded', date(item.EndDate, getConfiguration().ReleaseDateFormat));
    await writeChildren(albums,'albums',album=>group('album',()=>{if(album.Name!=null&&album.Name!=='')element('title',album.Name,2);element('year',album.ProductionYear,2);}));
  }
  if (isVideo) {
    lines.push('  <fileinfo>');
    if (!mediaStreams.length) lines.push('    <streamdetails />');
    else {
      lines.push('    <streamdetails>');
      for (const stream of mediaStreams) {
        const tag = typeof stream.Type === 'string' ? stream.Type.toLowerCase() : '';
        if (!isXmlLocalName(tag)) throw new TypeError('The media stream type is not a valid XML element name.');
        lines.push(`      <${tag}>`);
        const codec = /xvid/i.test(stream.CodecTag ?? '') ? 'xvid' : /divx/i.test(stream.CodecTag ?? '') ? 'divx' : stream.Codec;
        if (stream.Codec) { element('codec', codec, 4); element('micodec', codec, 4); }
        for (const [name, field] of [['bitrate', 'BitRate'], ['width', 'Width'], ['height', 'Height']] as const) element(name, stream[field], 4);
        optional('aspect', stream.AspectRatio, 4); optional('aspectratio', stream.AspectRatio, 4); element('framerate', stream.ReferenceFrameRate, 4);
        optional('language', stream.Language?.replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\uFEFF\uFFFE\uFFFF]/g, ''), 4);
        element('scantype', stream.IsInterlaced ? 'interlaced' : 'progressive', 4); element('channels', stream.Channels, 4); element('samplingrate', stream.SampleRate, 4);
        element('default', stream.IsDefault ? 'True' : 'False', 4); element('forced', stream.IsForced ? 'True' : 'False', 4); if (stream.IsOriginal) element('original', 'True', 4);
        if (stream.Type === 'Video') {
          if (item.RunTimeTicks != null) { element('duration', BigInt(item.RunTimeTicks) / 600000000n, 4); element('durationinseconds', BigInt(item.RunTimeTicks) / 10000000n, 4); }
          element('format3d', videoFormats[item.Video3DFormat ?? ''], 4);
        }
        lines.push(`      </${tag}>`);
      }
      lines.push('    </streamdetails>');
    }
    lines.push('  </fileinfo>');
  }
  const document = existingDocument ?? (existingXml ? readNfoSaveXml(existingXml) : null);
  if (document?.error) logger.error(document.error, document.phase === 'root'
    ? `Error reading existing xml tags from ${existingPath ?? item.Path}.` : 'Error reading existing nfo');
  for (const node of document?.root?.children ?? []) if (!used.has(node.name.toLowerCase())) lines.push('  ' + writeNfoXmlNode(node, {}, newLine));
  lines.push(`</${root}>`);
  return await spool.prepare();
  } catch(error) {
    try { await spool.dispose(); }
    catch(cleanup) { throw new AggregateError([error,cleanup], 'NFO serialization and cleanup failed.', {cause:error}); }
    throw error;
  }

  async function writeChildren(producer: NfoSaveOptions['tracks'], mode: 'tracks' | 'albums',
    write: (row: Omit<MemberRow, 'Name'> & { Name: string | null }) => void): Promise<void> {
    if(producer==null)return;
    if(typeof producer!=='function')throw new TypeError('NFO members require an owned sequence producer.');
    const sequence=await producer();
    let sequencePrimary: unknown;
    try {await sequence.aggregationSession(async(session,{plan})=>{
      const text=nativeTextSql(session.schemaName),collation=await resolvePostgresSearchCollation(session,new Intl.Collator().resolvedOptions().locale);
      let primaryError: unknown;
      const cleanupErrors: unknown[]=[];
      try {
      const trim="'"+clrWhitespaceCharacters.replaceAll("'","''")+"'";
      const culture=(value: string)=>`replace(replace(${value},chr(1)||'0',''),chr(1)||'1','') COLLATE ${q(collation.schema)}.${q(collation.name)}`;
      const name=`btrim(${text.projection('"Name"')},${trim})`,sort=`COALESCE(NULLIF(btrim(${text.projection('"SortName"')},${trim}),''),${name},'')`;
      const nameSort=culture(name),sortValue=culture(sort);
      const order=mode==='tracks'?`COALESCE("ParentIndexNumber",0),COALESCE("IndexNumber",0),${sortValue},${nameSort} NULLS FIRST,"Ordinal"`:`COALESCE("ProductionYear",0),${sortValue},${nameSort} NULLS FIRST,"Ordinal"`;
      const ordered=q('mm_nfo_members_'+randomUUID().replaceAll('-',''));
      try {
        await session.client.query(`CREATE TEMP TABLE ${ordered} AS WITH source AS (${plan.text}) SELECT source.*,row_number() OVER(ORDER BY ${order}) AS position FROM source`);
        await session.client.query(`CREATE UNIQUE INDEX ON ${ordered}(position)`);
        for(let after=0n;;){
          const page=(await session.client.query<MemberRow>(`SELECT * FROM ${ordered} WHERE position>$1 ORDER BY position LIMIT 128`,[after])).rows;
          if(!page.length)break;
          for(const row of page)write({...row,Name:row.Name==null?null:decodeNativeTextBytes(row.Name)});
          after=BigInt(page[page.length - 1].position);
        }
      } catch(error) {primaryError=error;throw error;}
      finally {
        try {await session.client.query(`DROP TABLE IF EXISTS ${ordered}`);}
        catch(error) {
          const failure: Readonly<Record<string, unknown>> = Object(error);
          if (!(primaryError && session.inTransaction && failure.code === '25P02')) { cleanupErrors.push(error); session.discardConnection(error); }
        }
      }
      } catch(error) {primaryError ??= error;throw error;}
      finally {await releasePostgresSearchCollation(collation,primaryError,cleanupErrors);}
    });} catch(error) {sequencePrimary=error;throw error;}
    finally {
      try {await sequence.close();}
      catch(cleanupError) {
        if (sequencePrimary) {
          const failure: Readonly<Record<string, unknown>> = Object(sequencePrimary);
          throw new AggregateError([sequencePrimary, cleanupError], failure.message === undefined ? undefined : String(failure.message), { cause: sequencePrimary });
        }
        throw cleanupError;
      }
    }
  }
}
