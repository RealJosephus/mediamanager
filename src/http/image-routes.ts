import { MIMEType } from 'node:util';
import { decodeBase64Body } from './base64-body.js';
import { accountRevisionCheck, configurationCheck, configurationSnapshot } from './configuration-revision.js';
import { BindingError, queryValue, HttpResult, notFound, noContent, httpError, booleanValue } from './binding.js';
import { nativeGuid, wireGuid } from '../users/native.js';
import { enumName } from '../sessions/binding.js';
import { clrTrim } from '../metadata/whitespace.js';
import { imageTypes } from '../metadata/image-paths.js';
import { mimeToExtension } from './mime-types.js';
import { failureProperty } from '../core/operation-failure.js';
import type { IncomingMessage } from 'node:http';
import type { QueryValues } from './binding.js';
import type { RouteAuthentication, RouteContext, RouteParameters, RouteRegistrar } from './route-contracts.js';

const formats = ['Bmp', 'Gif', 'Jpg', 'Png', 'Webp', 'Svg'] as const;
const invalid = (name: string, value: string) => new BindingError(name, `The value '${value}' is not valid.`);
function guid(value: string | null | undefined, name: string) {
  if (value == null || clrTrim(value) === '') return undefined;
  try { return nativeGuid(value); } catch { throw invalid(name, value); }
}
function enumeration<Name extends string>(value: string | null | undefined, name: string, names: readonly Name[], nullable = false) {
  if (value == null || clrTrim(value) === '') return undefined;
  let result;
  try { result = enumName(clrTrim(value), names); } catch { if (nullable) return undefined; throw invalid(name, value); }
  if (!nullable && typeof result === 'number') throw new BindingError(name, `The value '${value}' is invalid.`);
  return result;
}
function number(value: string | null | undefined, name: string, floating = false) {
  if (value == null || clrTrim(value) === '') return undefined;
  const text = value.replace(/\0+$/, '').replace(/^[\x09-\x0d ]+|[\x09-\x0d ]+$/g, '');
  if (floating && /^[+-]?(?:NaN|Infinity)$/i.test(text)) return /nan/i.test(text) ? NaN : text.startsWith('-') ? -Infinity : Infinity;
  if (!(floating ? /^[+-]?(?:\d[\d,]*(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i : /^[+-]?\d+$/).test(text)) throw invalid(name, value);
  const result = Number(text.replaceAll(',', ''));
  if (!floating && (result < -2147483648 || result > 2147483647)) throw invalid(name, value);
  return result;
}
type ImageBindingContext = { query: QueryValues; params: RouteParameters };
interface ImageRequestOptions {
  tag?: string;
  format?: typeof formats[number] | number;
  userId?: string;
  itemId?: string;
  imageType?: string | number;
  imageIndex?: number;
  width?: number;
  height?: number;
  maxWidth?: number;
  maxHeight?: number;
  fillWidth?: number;
  fillHeight?: number;
  quality?: number;
  unplayedCount?: number;
  blur?: number;
  percentPlayed?: number;
  bg?: string;
  foreground?: string;
}
export function bindImageOptions(context: ImageBindingContext, { user = false } = {}): ImageRequestOptions {
  const query = (name: string) => queryValue(context.query, name);
  const source = (name: string) => Object.hasOwn(context.params, name) ? context.params[name] : query(name);
  const result: ImageRequestOptions = { tag: source('tag'), format: enumeration(source('format'), 'format', formats, !Object.hasOwn(context.params, 'format')) };
  if (user) result.userId = guid(context.params.userId ?? query('userId'), 'userId');
  else result.itemId = guid(context.params.itemId, 'itemId');
  if (!user || context.params.imageType != null) {
    result.imageType = enumeration(context.params.imageType, 'imageType', imageTypes);
    result.imageIndex = number(source('imageIndex'), 'imageIndex');
    for (const key of ['width', 'height', 'maxWidth', 'maxHeight', 'fillWidth', 'fillHeight', 'quality', 'unplayedCount', 'blur'] as const) result[key] = number(source(key), key);
    result.percentPlayed = number(source('percentPlayed'), 'percentPlayed', true);
    result.bg = query('backgroundColor'); result.foreground = query('foregroundLayer');
  }
  return result;
}
export function bindSplashscreenOptions(context: { query: QueryValues }) {
  return { tag: queryValue(context.query, 'tag'), format: enumeration(queryValue(context.query, 'format'), 'format', formats, true) };
}

function imageUpload(request: IncomingMessage, signal: AbortSignal) {
  let mimeType: string | undefined, extension: string | null | undefined;
  try { mimeType = new MIMEType(request.headers['content-type'] ?? '').essence; }
  catch { /* Missing and malformed Content-Type use the same response. */ }
  if (mimeType?.startsWith('image/')) extension = mimeToExtension(mimeType);
  if (!mimeType || !extension) throw new HttpResult(400, 'Incorrect ContentType.', { text: true });
  return { mimeType, extension, async read() {
    const abort = () => request.destroy();
    const chunks: Uint8Array[] = [];
    let length = 0;
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      if (Number(request.headers['content-length']) > 30_000_000) throw new HttpResult(413);
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > 30_000_000) throw new HttpResult(413);
        chunks.push(chunk);
      }
    } finally { signal.removeEventListener('abort', abort); }
    const text = Buffer.concat(chunks, length).toString('latin1');
    return decodeBase64Body(text);
  } };
}

interface ImageMutationOptions { itemId?: string; type?: string | number; index: number; newIndex?: number }
function imageMutation(context: ImageBindingContext, { deleteImage = false, reorder = false } = {}): ImageMutationOptions {
  const imageIndex = context.params.imageIndex ?? (deleteImage ? queryValue(context.query, 'imageIndex') : undefined);
  const options: ImageMutationOptions = { itemId: guid(context.params.itemId, 'itemId'),
    type: enumeration(context.params.imageType, 'imageType', imageTypes), index: number(imageIndex, 'imageIndex') ?? 0 };
  if (reorder) {
    options.newIndex = number(queryValue(context.query, 'newIndex'), 'newIndex');
    if (options.newIndex === undefined) throw new BindingError('newIndex', 'The newIndex field is required.');
  }
  return options;
}

function profileMutationUser(context: Pick<RouteContext, 'params' | 'query'> & {
  auth: { UserId?: string | null; User?: { Id: string } | null; IsAdministrator?: boolean };
}, deleting = false) {
  const { params, query, auth } = context;
  const explicitId = guid(params.userId ?? queryValue(query, 'userId'), 'userId');
  if (params.imageType !== undefined) enumeration(params.imageType, 'imageType', imageTypes);
  number(params.index ?? (params.userId && deleting ? queryValue(query, 'index') : undefined), 'index');
  const id = explicitId && wireGuid(explicitId);
  if (!id || /^0+$/.test(id)) return auth.UserId ?? auth.User?.Id ?? '00000000-0000-0000-0000-000000000000';
  if (!auth.IsAdministrator && id !== auth.UserId) throw httpError(403, 'Forbidden');
  return id;
}

type ReadImage = (signal: AbortSignal) => ReturnType<typeof imageUpload>;
type ItemImageWrite = RouteContext & { checkImageRevision?: (revision: unknown) => void };
type ProfileImageWrite = RouteContext & { checkProfileRevision?: ReturnType<typeof accountRevisionCheck> };
interface RemoteImageOptions { type?: string | number; startIndex?: number; limit?: number; providerName?: string; includeAllLanguages: boolean }
interface ImageRouteService {
  info(itemId: string | undefined, options: { user?: RouteAuthentication['User']; embyClient?: boolean }): unknown;
  infoSnapshot?(itemId: string | undefined, options: { user?: RouteAuthentication['User'] }): Promise<{ value: unknown; revision: unknown }>;
  uploadItem(options: ImageMutationOptions, context: ItemImageWrite, read: ReadImage): unknown;
  deleteItem(options: ImageMutationOptions, context: ItemImageWrite): unknown;
  reorderItem(options: ImageMutationOptions, context: ItemImageWrite): unknown;
  updateProfile(id: string, context: ProfileImageWrite, read?: ReadImage): unknown;
  remoteImages(id: string | undefined, context: RouteContext, options?: RemoteImageOptions): unknown;
  downloadRemoteItem(options: { itemId?: string; type: string | number; imageUrl?: string }, context: ItemImageWrite): unknown;
  item(options: ImageRequestOptions, context: RouteContext): unknown;
  user(options: ImageRequestOptions, context: RouteContext): unknown;
  named(lookup: string, name: string, options: ImageRequestOptions, context: RouteContext): unknown;
}

export function registerImageRoutes(add: RouteRegistrar, { images, users }: {
  images?: ImageRouteService; users: Parameters<typeof accountRevisionCheck>[1];
},
  thumbnail?: (context: RouteContext, tag: string) => unknown) {
  if (!images) return;
  const handled = async (action: () => unknown) => {
    try { return await action(); }
    catch (error) { if (failureProperty(error, 'status') === 404 && failureProperty(error, 'code') === 'image-item-missing') return notFound(); throw error; }
  };
  const scope = (itemId?: string) => 'images/' + itemId;
  function writeContext(context: RouteContext): ItemImageWrite {
    if (context.embyClient || context.request.headers['if-match'] === undefined) return context;
    if (!images?.infoSnapshot) throw httpError(501, 'Image revisions are not available.');
    const itemId = guid(context.params.itemId, 'itemId');
    return { ...context, checkImageRevision: configurationCheck(context.request, scope(itemId), revision => revision) };
  }
  add('GET', '/Items/{itemId}/Images', context => handled(async () => {
    const itemId = guid(context.params.itemId, 'itemId'), options = { user: context.auth.User };
    const review = queryValue(context.query, 'enableImageRevision')?.toLowerCase() === 'true'
      || context.request.headers['if-match'] !== undefined;
    if (!review || context.embyClient || !images.infoSnapshot || !(context.auth.IsAdministrator || context.auth.IsApiKey)) {
      return images.info(itemId, context.embyClient ? { ...options, embyClient: true } : options);
    }
    const { value, revision } = await images.infoSnapshot(itemId, options);
    return configurationSnapshot(context, scope(itemId), value, revision);
  }));
  const itemPaths = ['/Items/{itemId}/Images/{imageType}', '/Items/{itemId}/Images/{imageType}/{imageIndex}'];
  const elevation = { policy: 'RequiresElevation' };
  add('POST', itemPaths, context => handled(async () => {
    await images.uploadItem(imageMutation(context), writeContext(context), signal => imageUpload(context.request, signal));
    return noContent();
  }), elevation);
  const removeItem = (context: RouteContext) => handled(async () => {
    await images.deleteItem(imageMutation(context, { deleteImage: true }), writeContext(context));
    return noContent();
  });
  add('DELETE', itemPaths, removeItem, elevation);
  add('POST', itemPaths.map(path => path + '/Delete'), removeItem, elevation);
  add('POST', '/Items/{itemId}/Images/{imageType}/{imageIndex}/Index', context => handled(async () => {
    await images.reorderItem(imageMutation(context, { reorder: true }), writeContext(context));
    return noContent();
  }), elevation);
  const profilePaths = ['/Users/{userId}/Images/{imageType}', '/Users/{userId}/Images/{imageType}/{index}'];
  const userPaths = ['/UserImage', ...profilePaths];
  function profileWrite(context: RouteContext): ProfileImageWrite {
    if (context.embyClient || context.request.headers['if-match'] === undefined) return context;
    return { ...context, checkProfileRevision: accountRevisionCheck(context, users) };
  }
  add('POST', userPaths, context => handled(async () => {
    await images.updateProfile(profileMutationUser(context), profileWrite(context), signal => imageUpload(context.request, signal));
    return noContent();
  }));
  const removeProfile = (context: RouteContext) => handled(async () => {
    await images.updateProfile(profileMutationUser(context, true), profileWrite(context));
    return noContent();
  });
  add('DELETE', userPaths, removeProfile);
  add('POST', profilePaths.map(path => path + '/Delete'), removeProfile);
  const remotePath = '/Items/{itemId}/RemoteImages';
  const remoteItemId = (context: Pick<RouteContext, 'params'>) => guid(context.params.itemId, 'itemId');
  add('GET', remotePath, context => handled(() => {
    const query = (name: string) => queryValue(context.query, name);
    return images.remoteImages(remoteItemId(context), context, {
      type: enumeration(query('type'), 'type', imageTypes), startIndex: number(query('startIndex'), 'startIndex'),
      limit: number(query('limit'), 'limit'), providerName: query('providerName'),
      includeAllLanguages: booleanValue(query('includeAllLanguages'), 'includeAllLanguages', false),
    });
  }));
  add('GET', remotePath + '/Providers', context => handled(() => images.remoteImages(remoteItemId(context), context)));
  add('POST', remotePath + '/Download', context => handled(async () => {
    const type = enumeration(queryValue(context.query, 'type'), 'type', imageTypes);
    if (type === undefined) throw new BindingError('type', 'The type field is required.');
    await images.downloadRemoteItem({ itemId: remoteItemId(context), type, imageUrl: queryValue(context.query, 'imageUrl') }, writeContext(context));
    return noContent();
  }), elevation);
  for (const method of ['GET', 'HEAD']) {
    add(method, [...itemPaths,
      '/Items/{itemId}/Images/{imageType}/{imageIndex}/{tag}/{format}/{maxWidth}/{maxHeight}/{percentPlayed}/{unplayedCount}'],
    context => handled(() => {
      if (thumbnail && context.params.imageType?.toLowerCase() === 'thumbnail' && context.params.imageIndex === undefined) {
        const tag = queryValue(context.query, 'tag');
        if (context.embyClient || tag?.startsWith('p1.')) return thumbnail(context, tag ?? '');
      }
      return images.item(bindImageOptions(context), context);
    }), { public: true, cachePublicImage: true });
    add(method, ['/UserImage', '/Users/{userId}/Images/{imageType}', '/Users/{userId}/Images/{imageType}/{imageIndex}'], context => {
      const options = bindImageOptions(context, { user: true });
      options.userId ??= context.auth.User?.Id;
      if (!options.userId || /^0+$/.test(options.userId.replaceAll('-', ''))) return new HttpResult(400, 'UserId is required if unauthenticated');
      return handled(() => images.user(options, context));
    }, { public: true, cachePublicImage: true });
    for (const [group, lookup] of Object.entries({ Artists: 'getArtist', Genres: 'getGenre',
      MusicGenres: 'getMusicGenre', Persons: 'getPerson', Studios: 'getStudio' })) {
      const base = `/${group}/{name}/Images/{imageType}`;
      const paths = group === 'Artists' ? [base + '/{imageIndex}'] : [base, base + '/{imageIndex}'];
      add(method, paths, context => handled(() => {
        const { name } = context.params;
        if (name === undefined || clrTrim(name) === '') throw new BindingError('name', 'The name field is required.');
        return images.named(lookup, name, bindImageOptions(context), context);
      }), { public: true, cachePublicImage: true });
    }
  }
}
