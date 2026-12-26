import { mediaResponseBody, vintWidth } from '@mediamanager/proxy';
import { httpError } from '../http/binding.js';

const clusterId = [0x1f, 0x43, 0xb6, 0x75];

/** Leave the response uncommitted until the proxy supplies media. A compact
 * window starts with an unknown-size Cluster and has a nonempty payload, even
 * when no media blocks survive track selection. Retain at most its EBML header. */
export async function* proxyMedia(response: Response, window: boolean, signal: AbortSignal) {
  if (!response.body) throw httpError(502, 'The stream proxy returned no media.');
  const reader = mediaResponseBody(response.body, signal).getReader();
  const prefix = window ? new Uint8Array(12) : undefined;
  let size = 0, target = 5, started = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value.byteLength) continue;
      let offset = 0;
      if (prefix && !started) {
        while (size < target && offset < value.length) {
          const byte = value[offset++];
          if (size === 4) {
            const width = vintWidth(byte);
            if (!width || byte !== (0xff >>> (width - 1))) throw httpError(502, 'Expected an unknown-size Cluster.');
            target = 4 + width;
          } else if (byte !== (clusterId[size] ?? 0xff)) throw httpError(502, 'Invalid proxy Cluster header.');
          prefix[size++] = byte;
        }
        if (offset === value.length) continue;
        yield prefix.subarray(0, size);
      }
      started = true;
      yield offset ? value.subarray(offset) : value;
    }
    if (!started && (window || response.headers.get('Content-Length') !== '0')) {
      throw httpError(502, 'The stream proxy returned an empty or truncated media response.');
    }
  } finally {
    // A bad header or an early iterator return can leave unread bytes even
    // when the transport has already stopped observing its fetch signal.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
