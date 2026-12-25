import { randomFill } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { BindingError, integerValue, queryValue } from './binding.js';
import { BinaryResult } from './binary-result.js';
import { requestIsLocal, requestNetworkInfo } from '../network/http-request.js';
import type { QueryValues } from './binding.js';
import type { RouteRegistrar } from './route-contracts.js';

const randomFillAsync = promisify(randomFill);

function bindBitrateTestQuery(query: QueryValues) {
  const raw = queryValue(query, 'size');
  if (raw !== undefined && raw.trim() === '') throw new BindingError('size', `The value '${raw}' is invalid.`);
  const size = integerValue(raw, 'size', 102400);
  if (size < 1 || size > 100000000) throw new BindingError('size',
    'The requested size must be greater than or equal to 1 and less than or equal to 100000000');
  return size;
}

export function registerClientNetworkRoutes(add: RouteRegistrar,
  { authentication }: { authentication: { isLocalNetwork(address: string | null): boolean } }) {
  add('GET', '/System/Endpoint', context => {
    const info = context.requestInfo ?? requestNetworkInfo(context.request);
    return {
      IsLocal: requestIsLocal(info),
      IsInNetwork: authentication.isLocalNetwork(context.remoteEndPoint)
    };
  });
  add('GET', '/Playback/BitrateTest', context => {
    // Jellyfin returns the entire rented array. Emby returns the requested
    // byte count even when the size is between buffer capacities.
    let length = context.embyClient ? context.queryInput : 16;
    while (length < context.queryInput) length *= 2;
    return new BinaryResult(async (_request, response) => {
      response.setHeader('Content-Type', 'application/octet-stream');
      response.setHeader('Content-Length', length);
      if (context.embyClient) response.setHeader('Cache-Control', 'no-cache, no-store, no-transform, must-revalidate');
      // Bound each allocation and let pipeline own disconnect/backpressure.
      // No media encoder, database or persistent file participates in this test.
      const chunks = async function* () {
        for (let remaining = length; remaining > 0;) {
          const chunk = Buffer.allocUnsafe(Math.min(65536, remaining));
          await randomFillAsync(chunk);
          remaining -= chunk.length;
          yield chunk;
        }
      };
      await pipeline(Readable.from(chunks(), { objectMode: false, highWaterMark: 65536 }), response);
    });
  }, { bindQuery: bindBitrateTestQuery });
}
