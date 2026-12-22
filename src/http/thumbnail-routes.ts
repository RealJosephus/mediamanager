import { pipeline } from 'node:stream/promises';
import { failureProperty } from '../core/operation-failure.js';
import { previewImage, previewLayout, visibleVersion } from '../playback/emby-thumbnails.js';
import { BinaryResult } from './binary-result.js';
import { BindingError, guidValue, httpError, integerValue, notFound, queryValue } from './binding.js';
import type { RouteAuthentication, RouteContext, RouteRegistrar } from './route-contracts.js';
import type { PreviewStore } from '../playback/emby-thumbnails.js';
import type { TrickplayInfoRow } from '../playback/trickplay.js';

interface PreviewAuthentication {
  thumbnailSigner?(auth: RouteAuthentication, scope: string, width: number): ((ticks: number) => string) | undefined;
  authenticateThumbnail?(tag: string, scope: string, ticks: number, current: RouteAuthentication):
    Promise<{ width: number; auth?: RouteAuthentication } | undefined>;
  authorize(auth: RouteAuthentication, options: { policy: string; remoteEndPoint: string | null; startupWizardCompleted: boolean }): unknown;
}
interface PreviewServices extends Partial<PreviewStore> {
  authentication: PreviewAuthentication;
  configuration: { IsStartupWizardCompleted?: boolean };
}

const cache = 'private, no-store';

function selection(context: RouteContext) {
  const item = guidValue(context.params.itemId, 'itemId');
  if (!item) throw new BindingError('itemId', 'An item is required.');
  const source = guidValue(queryValue(context.query, 'mediaSourceId'), 'mediaSourceId', item);
  return { item, source, scope: item + '/' + source };
}

function thumbnailSet(layout: TrickplayInfoRow, sign: (ticks: number) => string) {
  // Avoid allocating an entire movie's signed frame list before sending it.
  function* parts() {
    let output = '{"AspectRatio":' + layout.Width / layout.Height + ',"Thumbnails":[';
    for (let i = 0; i < layout.ThumbnailCount; i++) {
      const ticks = i * layout.Interval * 10000;
      output += (i ? ',' : '') + JSON.stringify({ PositionTicks: ticks, ImageTag: sign(ticks) });
      if (output.length >= 16384) { yield output; output = ''; }
    }
    yield output + ']}';
  }
  return new BinaryResult(async (_, response) => {
    response.setHeader('Cache-Control', cache);
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    await pipeline(parts(), response);
  });
}

export function registerThumbnailRoutes(add: RouteRegistrar, services: PreviewServices) {
  const { authentication, library, store, fileSystem } = services;
  if (!library || !store || !fileSystem?.readFile || !authentication.thumbnailSigner || !authentication.authenticateThumbnail) return;
  const previews = { library, store, fileSystem, previewMediaFiles: services.previewMediaFiles };
  const signer = authentication.thumbnailSigner.bind(authentication);
  const authenticate = authentication.authenticateThumbnail.bind(authentication);
  add('GET', '/Items/{itemId}/ThumbnailSet', async context => {
    if (!context.embyClient) return notFound();
    const { item, source, scope } = selection(context);
    const width = integerValue(queryValue(context.query, 'width'), 'width', 320);
    if (width <= 0) throw new BindingError('width', 'Width must be positive.');
    const version = await visibleVersion(library, item, source, context.auth.User);
    if (!version) return notFound();
    const layout = await previewLayout(store, version.Id, width, context.signal);
    if (!layout) return { Thumbnails: [] };
    const sign = signer(context.auth, scope, layout.Width);
    if (!sign) return notFound();
    return thumbnailSet(layout, sign);
  }, { abortOnDisconnect: true });

  // Use the ordinary item image route. A CSS request has no protocol header.
  return async (context: RouteContext, tag: string) => {
    const { item, source, scope } = selection(context);
    const position = queryValue(context.query, 'positionTicks');
    if (!position || !/^\d+$/u.test(position) || !Number.isSafeInteger(Number(position))) {
      throw new BindingError('positionTicks', 'A nonnegative preview time is required.');
    }
    const ticks = Number(position);
    const width = integerValue(queryValue(context.query, 'maxWidth'), 'maxWidth');
    const quality = integerValue(queryValue(context.query, 'quality'), 'quality', 90);
    if (width != null && width < 1) throw new BindingError('maxWidth', 'Maximum width must be positive.');
    if (quality < 1 || quality > 100) throw new BindingError('quality', 'Quality must be between 1 and 100.');
    try {
      const ticket = await authenticate(tag, scope, ticks, context.auth);
      if (!ticket) return notFound();
      const auth = ticket.auth ?? context.auth;
      authentication.authorize(auth, { policy: 'Default', remoteEndPoint: context.remoteEndPoint,
        startupWizardCompleted: !!services.configuration.IsStartupWizardCompleted });
      const version = await visibleVersion(library, item, source, auth.User);
      if (!version) return notFound();
      const layout = await previewLayout(store, version.Id, ticket.width, context.signal);
      if (!layout || layout.Width !== ticket.width) return notFound();
      const image = await previewImage(previews, version, layout, ticks, width ?? ticket.width, quality, context.signal);
      return image ? BinaryResult.bytes(image, 'image/jpeg', { headers: { 'Cache-Control': cache } }) : notFound();
    } catch (error) {
      const status = failureProperty(error, 'status');
      if (status === 401 || status === 403) throw httpError(status, 'Preview access denied.');
      throw error;
    }
  };
}
