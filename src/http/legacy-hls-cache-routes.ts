import path from 'node:path';
import { clrTrim } from '../metadata/whitespace.js';
import { requestPath } from '../network/http-request.js';
import { existingHlsCacheDirectory, hasLegacyHlsPlaylist, openLegacyHlsArtifact } from '../playback/legacy-hls-cache.js';
import { BindingError, HttpResult } from './binding.js';
import { binaryStreamResult } from './binary-result.js';
import { getMimeType } from './mime-types.js';
import type { EncodingPaths } from '../core/encoding-paths.js';
import type { NetworkRequest } from '../network/http-request.js';
import type { RouteParameters, RouteRegistrar } from './route-contracts.js';

const leaf = /^[a-z0-9_-][a-z0-9._-]*$/iu;
const segmentExtensions = new Set(['.ts', '.mp4']);
const invalidSegment = () => new HttpResult(400, 'Invalid segment.');
const missingSegment = () => new HttpResult(404, 'Hls segment not found.');

function requireRouteValues(params: RouteParameters) {
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || !clrTrim(value)) throw new BindingError(key, `The ${key} field is required.`);
  }
}

interface LegacyHlsRouteServices {
  encodingPaths?: Pick<EncodingPaths, 'getTranscodePath'>;
  playback?: { eventHlsArtifact?(playlistId: string, filename?: string, isPlaylist?: boolean): unknown };
}

export function registerLegacyHlsCacheRoutes(add: RouteRegistrar, { encodingPaths, playback }: LegacyHlsRouteServices) {
  const cacheDirectory = async () => existingHlsCacheDirectory(await encodingPaths?.getTranscodePath({ create: false }));
  const artifact = (directory: string | null, name: string) => binaryStreamResult(({ rangeHeader, ifRange, signal }) =>
    openLegacyHlsArtifact(directory, name, { rangeHeader, ifRange, signal }),
    { physicalFile: true, contentType: getMimeType(name) });
  const extension = (request: NetworkRequest) => path.extname(requestPath(request).replace(/\/$/u, ''));
  add('GET', ['/Audio/{itemId}/hls/{segmentId}/stream.mp3', '/Audio/{itemId}/hls/{segmentId}/stream.aac'],
    async ({ params, request }) => {
      requireRouteValues(params);
      if (!leaf.test(params.segmentId)) return invalidSegment();
      return artifact(await cacheDirectory(), params.segmentId + extension(request));
    }, { public: true });
  add('GET', '/Videos/{itemId}/hls/{playlistId}/stream.m3u8', async ({ params, request }) => {
    requireRouteValues(params);
    if (!leaf.test(params.playlistId)) return invalidSegment();
    return playback?.eventHlsArtifact?.(params.playlistId, undefined, true)
      ?? artifact(await cacheDirectory(), params.playlistId + extension(request));
  });
  add('GET', '/Videos/{itemId}/hls/{playlistId}/{segmentId}.{segmentContainer}', async ({ params, signal }) => {
    requireRouteValues(params);
    const { playlistId, segmentId, segmentContainer } = params;
    if (!leaf.test(playlistId) || !leaf.test(segmentId)) return invalidSegment();
    const fileExtension = '.' + segmentContainer;
    if (!segmentExtensions.has(fileExtension.toLowerCase())) return missingSegment();
    const live = playback?.eventHlsArtifact?.(playlistId, segmentId + fileExtension);
    if (live) return live;
    const directory = await cacheDirectory();
    return await hasLegacyHlsPlaylist(directory, playlistId, fileExtension, signal)
      ? artifact(directory, segmentId + fileExtension) : missingSegment();
  }, { public: true });
}
