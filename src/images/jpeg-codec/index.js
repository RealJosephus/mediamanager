import { Worker } from 'node:worker_threads';
import { MAX_IMAGE_DIMENSION, MAX_IMAGE_PIXELS, assertImageDimensions } from '../options.js';

const DEFAULT_DECODE_TIMEOUT_MS = 30_000;
const MAX_JPEG_INPUT_BYTES = 64 * 1024 * 1024;
const failed = message => Object.assign(new Error(message), { code: 'invalid-image' });
const operationFailure = errors => errors.length === 1 ? errors[0]
  : Object.assign(new AggregateError(errors, errors[0]?.message ?? 'JPEG decoder cleanup failed.', { cause: errors[0] }),
    Object.fromEntries(['code', 'status', 'statusCode'].filter(key => errors[0]?.[key] !== undefined).map(key => [key, errors[0][key]])));
function jpegScaleNumerator(scale) {
  for (let numerator = 8; numerator >= 2; numerator--) if (scale >= (numerator - 0.5) / 8) return numerator;
  return 1;
}
function jpegHeaderDimensions(bytes) {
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

export async function decodeJpegScaled(bytes, scale, { signal, timeoutMs = DEFAULT_DECODE_TIMEOUT_MS,
  maxDimension = MAX_IMAGE_DIMENSION, maxPixels = MAX_IMAGE_PIXELS, maxInputBytes = MAX_JPEG_INPUT_BYTES } = {}) {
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
    throw failed(error.message);
  }
  const input = Uint8Array.from(bytes);
  const worker = new Worker(new URL('./worker.js', import.meta.url), { trackUnmanagedFds: true });
  return new Promise((resolve, reject) => {
    let finishing = false, timer;
    const finish = async (error, result, errorPresent = true) => {
      if (finishing) return;
      finishing = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      const errors = errorPresent ? [error] : [];
      try { await worker.terminate(); }
      catch (failure) { errors.push(failure); }
      if (signal?.aborted && !errorPresent) errors.unshift(signal.reason);
      if (errors.length) reject(operationFailure(errors));
      else resolve({ data: Buffer.from(result.pixels), info: { width: result.width, height: result.height, channels: 4 } });
    };
    const abort = () => { finish(signal.reason).catch(reject); };
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        finish(Object.assign(new Error('JPEG decoding timed out.'), { code: 'timeout' })).catch(reject);
      }, timeoutMs);
      timer.unref?.();
    }
    worker.once('message', ({ error, ...result }) => {
      finish(error ? failed(error.message) : undefined, result, Boolean(error)).catch(reject);
    });
    worker.once('error', error => { finish(error).catch(reject); });
    worker.once('exit', () => { finish(failed('The JPEG decoder stopped before returning its pixels.')).catch(reject); });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    else {
      try { worker.postMessage({ bytes: input, numerator }, [input.buffer]); }
      catch (error) { finish(error).catch(reject); }
    }
  });
}
