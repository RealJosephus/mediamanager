import assert from 'node:assert/strict';
import { projectPlaybackInfoBody } from './http-body-projection.ts';

export function projectPlaybackRequestUrl(value: string, { token, playSessionId }: { token?: unknown; playSessionId?: unknown }) {
  return value.replace(/([?&])(api_key|ApiKey|PlaySessionId)=([^&#\r\n]*)/gu, (_match, separator, name: string, encoded: string) => {
    const credential = name === 'api_key' || name === 'ApiKey';
    const actual = decodeURIComponent(encoded);
    assert.ok(typeof actual === 'string' && actual.length > 0, 'A playback URL identity must be present.');
    assert.ok(actual === (credential ? token : playSessionId), 'A playback URL must use its admitted credential and session.');
    return separator + name + '=' + (credential ? '<token>' : '<session>');
  });
}

type TransportOptions = { status?: number; token?: unknown; path?: (value: string) => string };
type ProjectedStrings<Value> = Value extends string ? string : Value extends object
  ? { [Key in keyof Value]: ProjectedStrings<Value[Key]> } : Value;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function projectPlaybackTransportBody<Body>(body: Body, options?: TransportOptions): ProjectedStrings<Body>;
export function projectPlaybackTransportBody(body: unknown, { status, token, path }: TransportOptions = {}): unknown {
  const projected = projectPlaybackInfoBody(body, { status, path });
  if (status !== 200 || !isRecord(projected) || !Array.isArray(projected.MediaSources)) return projected;
  const identities = { token, playSessionId: isRecord(body) ? body.PlaySessionId : undefined };
  const delivery = (stream: unknown) => isRecord(stream) && typeof stream.DeliveryUrl === 'string'
    ? { ...stream, DeliveryUrl: projectPlaybackRequestUrl(stream.DeliveryUrl, identities) } : stream;
  projected.MediaSources = projected.MediaSources.map((source: unknown) => {
    if (!isRecord(source)) return source;
    const result = typeof source.TranscodingUrl === 'string'
      ? { ...source, TranscodingUrl: projectPlaybackRequestUrl(source.TranscodingUrl, identities) } : source;
    return Array.isArray(result.MediaStreams) ? { ...result, MediaStreams: result.MediaStreams.map(delivery) } : result;
  });
  return projected;
}

// Historical summaries omit only the admitted playback session's root field.
export function playbackTransportSummary<Body>(body: Body, token: unknown): Body extends object ? Omit<ProjectedStrings<Body>, 'PlaySessionId'> : Body;
export function playbackTransportSummary(body: unknown, token: unknown): unknown {
  const projected = projectPlaybackTransportBody(body, { status: 200, token });
  if (!isRecord(projected) || !Array.isArray(projected.MediaSources)) return projected;
  if (projected.MediaSources.length) {
    assert.ok(isRecord(body) && typeof body.PlaySessionId === 'string' && body.PlaySessionId.length > 0,
      'PlaybackInfo must supply its actual session.');
  }
  delete projected.PlaySessionId;
  return projected;
}

// Supply explicit expectations for fields added after a historical capture.
export function withStreamDiagnostics(body: { MediaSources: Array<{ MediaStreams: unknown[] }> }, errorsForStream: (arg: { Type: string | number; }) => { length: number }) {
  const MediaSources = body.MediaSources.map((source) => ({ ...source, MediaStreams: source.MediaStreams.map((stream: unknown) => {
    const DirectPlayErrors = errorsForStream((stream as { Type: string | number; }));
    return { ...(stream as object), DirectPlayErrors, SupportsDirectPlay: DirectPlayErrors.length === 0 };
  }) }));
  return { ...body, MediaSources };
}

export function projectHlsRequestIdentities(text: string, identities: { token: string; playSessionId: string; }) {
  return text.split(/(\r?\n)/u).map(line => {
    const trimmed = line.trimStart();
    if (trimmed && !trimmed.startsWith('#')) return projectPlaybackRequestUrl(line, identities);
    if (/^#EXT-X-(?:MEDIA|MAP|KEY|SESSION-KEY|I-FRAME-STREAM-INF):/u.test(trimmed)) {
      const separator = line.indexOf(':') + 1;
      const attributes = line.slice(separator).replace(/(^|,)([ \t]*)([^=,]+)=(?:"([^"]*)"|([^,]*))/gu,
        (match, begin, space, name: string, quoted) => name.trim() === 'URI' && quoted !== undefined
          ? begin + space + name + '="' + projectPlaybackRequestUrl(quoted, identities) + '"' : match);
      return line.slice(0, separator) + attributes;
    }
    return line;
  }).join('');
}
