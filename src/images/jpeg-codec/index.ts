import { Worker } from 'node:worker_threads';
import { MAX_IMAGE_DIMENSION, MAX_IMAGE_PIXELS, assertImageDimensions } from '../options.js';
import { failureProperty } from '../../core/operation-failure.js';

const DEFAULT_DECODE_TIMEOUT_MS = 30_000;
export const MAX_JPEG_INPUT_BYTES = 64 * 1024 * 1024;

export interface JpegWorkerRequest {
  bytes: Uint8Array;
  numerator: number;
}
export interface JpegWorkerPixels {
  pixels: Uint8Array;
  width: number;
  height: number;
}
export type JpegWorkerReply = JpegWorkerPixels | { error: { message: string } };
type DecodeOutcome = JpegWorkerPixels | { error: unknown };
interface JpegDecodeOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxDimension?: number;
  maxPixels?: number;
  maxInputBytes?: number;
}

const failed = (message?: string) => Object.assign(new Error(message), { code: 'invalid-image' });
function operationFailure(errors: readonly unknown[]): unknown {
  if (errors.length === 1) return errors[0];
  const primary = errors[0], message = failureProperty(primary, 'message') ?? 'JPEG decoder cleanup failed.';
  return Object.assign(new AggregateError(errors, String(message), { cause: primary }),
    Object.fromEntries(['code', 'status', 'statusCode'].filter(key => failureProperty(primary, key) !== undefined)
      .map(key => [key, failureProperty(primary, key)])));
}
function jpegScaleNumerator(scale: number) {
  for (let numerator = 8; numerator >= 2; numerator--) if (scale >= (numerator - 0.5) / 8) return numerator;
  return 1;
}
export function jpegHeaderDimensions(bytes: Uint8Array) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 1 < bytes.length) {
    while (offset < bytes.length && bytes[offset] !== 0xff) offset++;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.length) break;
    const length = (bytes[offset] << 8) | bytes[offset + 1];
    if (length < 2 || offset + length > bytes.length) break;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      if (length < 7) return null;
      const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
      const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
      return { width, height };
    }
    offset += length;
  }
  return null;
}

export async function decodeJpegScaled(bytes: unknown, scale: number, { signal, timeoutMs = DEFAULT_DECODE_TIMEOUT_MS,
  maxDimension = MAX_IMAGE_DIMENSION, maxPixels = MAX_IMAGE_PIXELS, maxInputBytes = MAX_JPEG_INPUT_BYTES }: JpegDecodeOptions = {}) {
  signal?.throwIfAborted();
  if (!(bytes instanceof Uint8Array) || !bytes.length) throw failed('JPEG decoding requires nonempty image bytes.');
  if (bytes.length > maxInputBytes) throw failed('JPEG input exceeds the maximum supported byte size.');
  const numerator = jpegScaleNumerator(scale);
  const declared = jpegHeaderDimensions(bytes);
  if (!declared) throw failed('JPEG frame dimensions could not be read.');
  try {
    assertImageDimensions(declared.width, declared.height, { maxDimension, maxPixels });
    assertImageDimensions(Math.ceil(declared.width * numerator / 8), Math.ceil(declared.height * numerator / 8),
      { maxDimension, maxPixels });
  } catch (error) {
    throw failed(error instanceof Error ? error.message : undefined);
  }
  const input = Uint8Array.from(bytes);
  const worker = new Worker(new URL('./worker.js', import.meta.url), { trackUnmanagedFds: true });
  return new Promise<{ data: Buffer; info: { width: number; height: number; channels: 4 } }>((resolve, reject) => {
    let finishing = false, timer: NodeJS.Timeout | undefined;
    const finish = async (outcome: DecodeOutcome) => {
      if (finishing) return;
      finishing = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      const errors: unknown[] = 'error' in outcome ? [outcome.error] : [];
      try { await worker.terminate(); }
      catch (failure) { errors.push(failure); }
      if (signal?.aborted && !('error' in outcome)) errors.unshift(signal.reason);
      if (errors.length) reject(operationFailure(errors));
      else if (!('error' in outcome)) resolve({ data: Buffer.from(outcome.pixels), info: { width: outcome.width, height: outcome.height, channels: 4 } });
    };
    const abort = () => { finish({ error: signal?.reason }).catch(reject); };
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        finish({ error: Object.assign(new Error('JPEG decoding timed out.'), { code: 'timeout' }) }).catch(reject);
      }, timeoutMs);
      timer.unref?.();
    }
    worker.once('message', (message: unknown) => {
      const { error, pixels, width, height }: Readonly<Record<string, unknown>> = Object(message);
      if (error) {
        const detail = failureProperty(error, 'message');
        finish({ error: failed(detail === undefined ? undefined : String(detail)) }).catch(reject);
      } else if (pixels instanceof Uint8Array && typeof width === 'number' && typeof height === 'number') {
        finish({ pixels, width, height }).catch(reject);
      } else finish({ error: failed('The JPEG decoder returned invalid pixels.') }).catch(reject);
    });
    worker.once('error', error => { finish({ error }).catch(reject); });
    worker.once('exit', () => { finish({ error: failed('The JPEG decoder stopped before returning its pixels.') }).catch(reject); });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    else {
      const request: JpegWorkerRequest = { bytes: input, numerator };
      try { worker.postMessage(request, [input.buffer]); }
      catch (error) { finish({ error }).catch(reject); }
    }
  });
}
