import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { BindingError, guidValue, queryValue, notFound } from './binding.js';
import { BinaryResult } from './binary-result.js';
import { jsonProfile } from './json-profile.js';
import { stringifyNativeJson } from '../core/json.js';
import { clrTrim } from '../metadata/whitespace.js';
import { MediaSegmentService, mediaSegmentTypes } from '../library/media-segment-service.js';
import type { SegmentLibrary } from '../library/media-segment-service.js';
import { failureProperty } from '../core/operation-failure.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { QueryValues } from './binding.js';
import type { RouteAuthentication, RouteParameters, RouteRegistrar } from './route-contracts.js';

const values = (query: QueryValues, name: string) => [...query].filter(([key]) => key.toLowerCase() === name.toLowerCase()).map(([, value]) => value);

export function bindMediaSegmentQuery(query: QueryValues, params: RouteParameters) {
  let failure: BindingError | undefined;
  const fail = (name: string, message: string) => {
    if (!failure) failure = new BindingError(name, message);
    else (failure.errors[name] ??= []).push(message);
  };
  let itemId: string | undefined;
  try { itemId = guidValue(params.itemId, 'itemId'); }
  catch (error) { if (!(error instanceof BindingError)) throw error; for (const message of error.errors.itemId) fail('itemId', message); }
  const name = 'includeSegmentTypes', types: number[] = [], direct = values(query, name), indexes = values(query, name + '.index');
  const parse = (raw: string | undefined, key: string, attempted = raw) => {
    if (raw === undefined) { types.push(0); return true; }
    if (clrTrim(raw) === '') { fail(key, `The value '${attempted}' is invalid.`); return false; }
    let result = 0;
    for (const part of raw.split(',')) {
      const token = clrTrim(part), named = mediaSegmentTypes.findIndex(value => value.toLowerCase() === token.toLowerCase());
      const numeric = /^[+-]?\d+$/u.test(token) ? Number(token) : named < 0 ? undefined : named;
      if (numeric === undefined || !Number.isInteger(numeric) || numeric < -2147483648 || numeric > 2147483647) {
        fail(key, `The value '${attempted}' is not valid.`); return false;
      }
      result |= numeric;
    }
    if (result < 0 || result >= mediaSegmentTypes.length) { fail(key, `The value '${attempted}' is invalid.`); return false; }
    types.push(result); return true;
  };
  let supplied = direct.length > 0 || indexes.length > 0;
  if (direct.length) for (const value of direct) parse(value, name);
  else if (indexes.length) for (const index of indexes) {
    const key = `${name}[${index}]`; parse(queryValue(query, key), key, values(query, key).join(','));
  }
  else for (let index = 0; ; index++) {
    const key = `${name}[${index}]`, value = queryValue(query, key);
    if (value === undefined) break;
    supplied = true; if (!parse(value, key, values(query, key).join(','))) break;
  }
  if (failure) throw failure;
  return { itemId, includeSegmentTypes: supplied ? types : null };
}

interface SegmentReader {
  read(itemId: string | undefined, options: {
    user?: RouteAuthentication['User'];
    includeSegmentTypes?: readonly number[] | null;
    signal: AbortSignal;
    consume(metadata: object, pages: AsyncIterable<readonly unknown[]>): Promise<void>;
  }): unknown;
}
interface MediaSegmentRouteServices {
  mediaSegments?: SegmentReader;
  store?: Pick<PostgresStore<PostgresDatabase>, 'run'>;
  library?: object;
}

function hasSegmentLibrary(library: object | undefined): library is SegmentLibrary {
  return typeof failureProperty(library, 'withItemRecord') === 'function'
    && typeof failureProperty(library, 'getCollectionFolders') === 'function'
    && failureProperty(library, 'options') != null;
}

export function registerMediaSegmentRoutes(add: RouteRegistrar, services: MediaSegmentRouteServices) {
  const { mediaSegments, store, library } = services;
  const segments: SegmentReader | undefined = mediaSegments ?? (store && hasSegmentLibrary(library)
    ? new MediaSegmentService({ store, library }) : undefined);
  add('GET', '/MediaSegments/{itemId}', context => new BinaryResult(async (request, response) => {
    const disconnected = new AbortController();
    const abort = () => { if (!response.writableFinished) disconnected.abort(); };
    request.once('aborted', abort); response.once('close', abort);
    const signal = AbortSignal.any([context.signal, disconnected.signal]);
    if (request.aborted || response.destroyed) abort();
    const completion = finished(response, { cleanup: true }); void completion.catch(() => {});
    const profile = jsonProfile(request.headers.accept ?? ''), camel = profile === 'CamelCase';
    const write = async (text: string) => { signal.throwIfAborted(); if (!response.write(text)) await once(response, 'drain', { signal }); };
    try {
      if (!segments) throw new TypeError('Media segment reads require a library and database store.');
      await segments.read(context.queryInput.itemId, { user: context.auth.User, includeSegmentTypes: context.queryInput.includeSegmentTypes,
        signal, consume: async (metadata, pages) => {
          signal.throwIfAborted();
          response.setHeader('Content-Type', 'application/json' + (profile ? '; profile="' + profile + '"' : '') + '; charset=utf-8');
          await write(camel ? '{"items":[' : '{"Items":['); let first = true;
          for await (const rows of pages) for (const row of rows) {
            await write((first ? '' : ',') + stringifyNativeJson(row, { camel })); first = false;
          }
          const serialized = stringifyNativeJson(metadata, { camel });
          if (serialized === undefined) throw new TypeError('Expected media segment metadata to serialize.');
          await write('],' + serialized.slice(1)); response.end(); await completion;
        } });
    } catch (error) {
      if (!response.writableFinished && (response.headersSent || signal.aborted)) response.destroy();
      if (!response.headersSent && failureProperty(error, 'status') === 404) throw notFound();
      throw error;
    } finally { request.removeListener('aborted', abort); response.removeListener('close', abort); }
  }), { bindQuery: bindMediaSegmentQuery });
}
