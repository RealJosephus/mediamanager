import { quoteIdentifier as q } from './model.js';
import { nativeTextSql } from './native-text-sql.js';

export const embyFormatKeys = ['containers', 'audiocodecs', 'audiolayouts', 'videocodecs',
  'extendedvideotypes', 'subtitlecodecs'] as const;
export type EmbyFormatKey = typeof embyFormatKeys[number];
export type EmbyMediaFacet = EmbyFormatKey | 'audiolanguages' | 'subtitlelanguages' | 'videolanguages' | 'streamlanguages';

// A choice and its item predicate must use the same stored identity. Never
// derive these keys from a localized track title or a transcoding profile.
export function mediaFacetSource(schema: string, key: EmbyMediaFacet) {
  const sql = nativeTextSql(schema);
  const table = (name: string) => q(schema) + '.' + q(name);
  if (key === 'containers') {
    const data = sql.safeItemData('format_item."Type"', 'format_item."Data"');
    const container = sql.projection(sql.jsonTextBytes('(' + data + ')::json', "'Container'"));
    // ffprobe can return "mov,mp4,m4a,3gp,3g2,mj2" for one MP4. Match
    // originalContainers() for Emby without rewriting imported item data.
    const path = sql.projection('format_item."Path"');
    const extension = `lower(substring(split_part(split_part(${path}, '?', 1), '#', 1)
      COLLATE "C" from '[.]([A-Za-z0-9_-]+)$'))`;
    const value = `(SELECT fmt.name
      FROM unnest(string_to_array(${container}, ',')) WITH ORDINALITY part(token, position)
      CROSS JOIN LATERAL (SELECT lower(btrim(part.token) COLLATE "C") AS name, ${extension} AS ext) fmt
      WHERE fmt.name ~ '^[a-z0-9][a-z0-9_-]*$'
      ORDER BY (fmt.name = CASE fmt.ext WHEN 'm4v' THEN 'mp4' ELSE fmt.ext END) DESC NULLS LAST, part.position
      LIMIT 1)`;
    return { from: table('BaseItems') + ' format_item', owner: 'format_item."Id"',
      value, where: 'format_item."IsFolder" IS FALSE' };
  }

  const audio = key === 'audiocodecs' || key === 'audiolayouts' || key === 'audiolanguages';
  const subtitle = key === 'subtitlecodecs' || key === 'subtitlelanguages';
  const type = audio ? 0 : subtitle ? 2 : 1;
  const text = (column: string) => sql.projection('format_stream.' + q(column));
  const token = (column: string) => 'lower(btrim(' + text(column) + ') COLLATE "C")';
  let value: string;
  switch (key) {
    case 'audiolanguages':
    case 'videolanguages':
    case 'streamlanguages':
    case 'subtitlelanguages':
      value = `COALESCE(NULLIF(${text('Language')}, ''), 'und')`;
      break;
    case 'audiolayouts':
      value = `COALESCE(NULLIF(${token('ChannelLayout')}, ''), CASE
        WHEN format_stream."Channels" = 1 THEN 'mono'
        WHEN format_stream."Channels" = 2 THEN 'stereo'
        WHEN format_stream."Channels" > 2 THEN format_stream."Channels"::text END)`;
      break;
    case 'extendedvideotypes':
      value = `CASE
        WHEN ${token('CodecTag')} IN ('dovi','dvh1','dvhe','dav1')
          OR (format_stream."DvProfile" IN (5,7,8,10) AND format_stream."RpuPresentFlag" = 1
            AND format_stream."BlPresentFlag" = 1 AND format_stream."DvBlSignalCompatibilityId" IN (0,1,2,4,6))
          THEN 'DolbyVision'
        WHEN ${token('ColorTransfer')} = 'smpte2084' THEN
          CASE WHEN format_stream."Hdr10PlusPresentFlag" IS TRUE THEN 'Hdr10Plus' ELSE 'Hdr10' END
        WHEN ${token('ColorTransfer')} = 'arib-std-b67' THEN 'HyperLogGamma'
        ELSE 'None' END`;
      break;
    default:
      value = token('Codec');
  }
  return { from: table('MediaStreamInfos') + ' format_stream', owner: 'format_stream."ItemId"', value,
    where: key === 'streamlanguages' ? 'format_stream."StreamType" IN (0,1,2)' : 'format_stream."StreamType" = ' + type };
}
