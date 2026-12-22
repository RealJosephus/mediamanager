import { BindingError, HttpResult, badRequest, noContent, guidValue, queryValue, notFound, httpError } from '../http/binding.js';
import { clrTrim } from '../metadata/whitespace.js';
import { nativeFileName } from '../library/native-path.js';
import { reviewedMediaWrite, type MediaRevisionEditor } from '../http/reviewed-media-write.js';
import { createLyricService } from './service.js';
import { maximumLyricBytes } from './parser.js';
import type { RouteContext, RouteParameters, RouteRegistrar } from '../http/route-contracts.js';
import type { LyricRuntimeServices, LyricService } from './service.js';

interface LyricQuery { itemId?: string; fileName?: string }
type RemoteLyricQuery = LyricQuery & { lyricId: string };
interface LyricRouteServices extends LyricRuntimeServices {
  metadataEditor?: MediaRevisionEditor;
  lyrics?: Pick<LyricService, 'read' | 'withAudio' | 'save' | 'queueRefresh' | 'delete' | 'search' | 'download' | 'readRemote'>;
}

export function bindLyricQuery(query: URLSearchParams, params: RouteParameters, upload = false): LyricQuery {
  let itemId: string | undefined, fileName: string | undefined, failure: BindingError | undefined;
  try { itemId = guidValue(params.itemId, 'itemId'); } catch (error) { if (!(error instanceof BindingError)) throw error; failure = error; }
  if (upload) {
    fileName = queryValue(query, 'fileName');
    if (fileName === undefined || clrTrim(fileName) === '') {
      const error = new BindingError('fileName', 'The fileName field is required.');
      if (failure) failure.errors.fileName = error.errors.fileName; else failure = error;
    }
  }
  if (failure) throw failure;
  return { itemId, ...(upload ? { fileName } : {}) };
}
const bindUploadLyricQuery = (query: URLSearchParams, params: RouteParameters) => bindLyricQuery(query, params, true);

function bindRemoteLyricQuery(query: URLSearchParams, params: RouteParameters): RemoteLyricQuery {
  let result: LyricQuery, failure: BindingError | undefined;
  try { result = params.itemId === undefined ? {} : bindLyricQuery(query, params); }
  catch (error) { if (!(error instanceof BindingError)) throw error; failure = error; result = {}; }
  const lyricId = params.lyricId ?? '';
  if (clrTrim(lyricId) === '') {
    const error = new BindingError('lyricId', 'The lyricId field is required.');
    if (failure) failure.errors.lyricId = error.errors.lyricId; else failure = error;
  }
  if (failure) throw failure;
  return { ...result, lyricId };
}

async function uploadBytes(context: Pick<RouteContext, 'request' | 'signal'>) {
  const chunks: Buffer[] = []; let size = 0;
  const abort = () => context.request.destroy();
  context.signal.addEventListener('abort', abort, { once: true });
  try {
    context.signal.throwIfAborted();
    for await (const incoming of context.request) {
      const chunk: Uint8Array | string = incoming;
      size += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength;
      if (size > maximumLyricBytes) throw httpError(413, 'Request body too large.');
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  } finally { context.signal.removeEventListener('abort', abort); }
}

export function registerLyricRoutes(add: RouteRegistrar, services: LyricRouteServices) {
  const lyrics = services.lyrics ?? createLyricService(services);
  add('GET', '/Audio/{itemId}/Lyrics', async context => {
    const result = await lyrics.read(context.queryInput.itemId, { user: context.auth.User, signal: context.signal });
    return result ?? notFound();
  }, { bindQuery: bindLyricQuery, abortOnDisconnect: true });
  const policy = 'LyricManagement';
  add('POST', '/Audio/{itemId}/Lyrics', async context => {
    const result = await lyrics.withAudio(context.queryInput.itemId, { user: context.auth.User }, async item => {
      if (!(Number(context.request.headers['content-length']) > 0)) return new HttpResult(400, 'No lyrics uploaded', { text: true });
      const filename = nativeFileName(context.queryInput.fileName ?? '', { windows: process.platform === 'win32' }), dot = filename.lastIndexOf('.'),
        format = dot < 0 ? '' : filename.slice(dot + 1);
      if (!format) return new HttpResult(400, 'Extension is required on filename', { text: true });
      const review = reviewedMediaWrite(services.metadataEditor, context, context.queryInput.itemId);
      const uploaded = await lyrics.save(item, format, await uploadBytes(context), { signal: context.signal, commit: review?.commit });
      if (uploaded === null) return badRequest();
      lyrics.queueRefresh(item); return uploaded;
    });
    return result ?? notFound();
  }, { policy, bindQuery: bindUploadLyricQuery });
  add('DELETE', '/Audio/{itemId}/Lyrics', async context => (await lyrics.withAudio(context.queryInput.itemId,
    { user: context.auth.User }, async item => {
      const review = reviewedMediaWrite(services.metadataEditor, context, context.queryInput.itemId);
      await lyrics.delete(item, { signal: context.signal, commit: review?.commit });
      return noContent();
    })) ?? notFound(),
  { policy, bindQuery: bindLyricQuery });
  add('GET', '/Audio/{itemId}/RemoteSearch/Lyrics', async context => (await lyrics.withAudio(context.queryInput.itemId,
    { user: context.auth.User }, item => lyrics.search(item, { signal: context.signal }))) ?? notFound(),
  { policy, bindQuery: bindLyricQuery, abortOnDisconnect: true });
  add('POST', '/Audio/{itemId}/RemoteSearch/Lyrics/{lyricId}', async context => (await lyrics.withAudio(context.queryInput.itemId,
    { user: context.auth.User }, async item => {
      const review = reviewedMediaWrite(services.metadataEditor, context, context.queryInput.itemId);
      await review?.check();
      const result = await lyrics.download(item, context.queryInput.lyricId, { signal: context.signal, commit: review?.commit });
      if (result !== null) lyrics.queueRefresh(item);
      return result;
    })) ?? notFound(), { policy, bindQuery: bindRemoteLyricQuery });
  add('GET', '/Providers/Lyrics/{lyricId}', async context =>
    (await lyrics.readRemote(context.queryInput.lyricId, { signal: context.signal })) ?? notFound(),
  { policy, bindQuery: bindRemoteLyricQuery, abortOnDisconnect: true });
}
