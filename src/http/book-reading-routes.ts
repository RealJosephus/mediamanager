import { BinaryResult, vfsStreamResult } from './binary-result.js';
import { BindingError, guidValue, HttpResult, integerValue } from './binding.js';
import type { RouteAuthentication, RouteRegistrar } from './route-contracts.js';
import type { BookReadingService } from '../library/book-reading.js';
import { domainError } from '../users/native.js';

interface BookReadingRoutes {
  bookReading?: Pick<BookReadingService, 'locate' | 'manifest' | 'page' | 'progress' | 'vfs'>;
}

function viewer(auth: RouteAuthentication) {
  if (!auth.User || auth.IsApiKey) throw domainError(403, 'A personal account is required to read a book.');
  return auth.User;
}

function itemId(value: string | undefined) {
  const parsed = guidValue(value, 'itemId');
  if (!parsed) throw new BindingError('itemId', 'A book identifier is required.');
  return parsed;
}

function bindProgress(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BindingError('', 'Reading progress is required.');
  const { Page, Fraction, Finished } = body as Record<string, unknown>;
  if (Page !== undefined && typeof Page !== 'number') throw new BindingError('Page', 'The page must be a number.');
  if (Fraction !== undefined && typeof Fraction !== 'number') throw new BindingError('Fraction', 'The fraction must be a number.');
  if (Finished !== undefined && typeof Finished !== 'boolean') throw new BindingError('Finished', 'The finished status must be a boolean.');
  return { page: Page, fraction: Fraction, finished: Finished === true };
}

export function registerBookReadingRoutes(add: RouteRegistrar, { bookReading }: BookReadingRoutes) {
  if (!bookReading) return;
  const root = '/MediaManager/Books/{itemId}' as const;
  add('GET', root, async context => new HttpResult(200, await bookReading.manifest(
    itemId(context.params.itemId), viewer(context.auth), context.signal), {
    headers: { 'Cache-Control': 'private, no-store' },
  }), { abortOnDisconnect: true });
  add('PUT', `${root}/Progress` as const, async context => {
    await bookReading.progress(itemId(context.params.itemId), viewer(context.auth),
      bindProgress(context.body), context.signal);
    return new HttpResult(204);
  }, { body: true, abortOnDisconnect: true });
  for (const method of ['GET', 'HEAD']) {
    add(method, `${root}/File` as const, async context => {
      const book = await bookReading.locate(itemId(context.params.itemId), viewer(context.auth));
      const file = vfsStreamResult(bookReading.vfs, book.access, { contentType: book.mimeType, includeEntityTag: true });
      return new BinaryResult((request, response) => {
        response.setHeader('Cache-Control', 'private, no-store');
        response.setHeader('X-Content-Type-Options', 'nosniff');
        return file.send(request, response);
      });
    }, { corsExposeHeaders: ['Accept-Ranges', 'Content-Range', 'Content-Length', 'ETag'], abortOnDisconnect: true });
    add(method, `${root}/Pages/{page}` as const, async context => {
      const page = integerValue(context.params.page, 'page');
      if (page === undefined || page < 0) throw new BindingError('page', 'The page must be a zero-based index.');
      const image = await bookReading.page(itemId(context.params.itemId), viewer(context.auth), page, context.signal);
      return BinaryResult.bytes(image.bytes, image.contentType, { headers: {
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      } });
    }, { abortOnDisconnect: true });
  }
}
