import { MatroskaClusterStripper, mediaResponseBody } from '@mediamanager/proxy';
import { httpError } from '../http/binding.js';
import type { StreamDeliverySelection } from './stream-delivery.js';

const clusterId = [0x1f, 0x43, 0xb6, 0x75];

/** Hold a fixed prefix so small responses and split headers can fail over
 * before the first write. Large frames pass through without being copied. */
export async function* proxyMedia(response: Response, window: StreamDeliverySelection['window'], signal: AbortSignal) {
  if (!response.body) throw httpError(502, 'The stream proxy returned no media.');
  const verifier = window && MatroskaClusterStripper.verifyWindow({
    keepTracks: window.tracks, windowLength: window.end - window.start + 1, preserveOffsets: window.layout === 'sparse',
  });
  const reader = mediaResponseBody(response.body, signal).getReader();
  const prefix = window ? new Uint8Array(256) : undefined;
  let size = 0, started = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value.byteLength) continue;
      if (prefix && !started) {
        // Reject even a stalled response with one incorrect initial byte.
        for (let i = 0; i < value.length && i + size < clusterId.length; ++i) {
          if (value[i] !== clusterId[size + i]) throw httpError(502, 'Invalid proxy Cluster header.');
        }
      }
      verifier?.push(value);
      if (prefix && !started) {
        if (size + value.length <= prefix.length) {
          prefix.set(value, size);
          size += value.length;
          continue;
        }
        if (size) yield prefix.subarray(0, size);
      }
      started = true;
      yield value;
    }
    verifier?.finish();
    if (!started && prefix && size) yield prefix.subarray(0, size);
    else if (!started && response.headers.get('Content-Length') !== '0') {
      throw httpError(502, 'The stream proxy returned an empty or truncated media response.');
    }
  } finally {
    // A bad window or an early iterator return can leave unread bytes even
    // when the transport has already stopped observing its fetch signal.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
