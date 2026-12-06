import { Worker } from 'node:worker_threads';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
import { encodeRenderedImage } from './renderer.js';
import type { DecodedImagePixels } from './renderer.js';
import type { ImageOutputFormat, ImageRenderOptions, ImageSize } from './options.js';

const inlinePixelLimit = 1024 * 1024;
export interface RenderWorkerRequest {
  decoded: DecodedImagePixels;
  target: ImageSize;
  settings: ImageRenderOptions;
  format: ImageOutputFormat;
  quality?: number;
}

export async function encodeImagePixels(decoded: DecodedImagePixels, target: ImageSize, options: ImageRenderOptions,
  format: ImageOutputFormat, quality?: number | null, signal?: AbortSignal) {
  quality ??= undefined;
  const { width, height } = decoded.info;
  const { BackgroundColor, ForegroundLayer, UnplayedCount, PercentPlayed, Blur } = options;
  const settings = { BackgroundColor, ForegroundLayer, UnplayedCount, PercentPlayed, Blur };
  signal?.throwIfAborted();
  if (Math.max(width * height, target.Width * target.Height) < inlinePixelLimit) {
    return encodeRenderedImage(decoded, target, settings, format, quality);
  }
  const { data: pixels } = decoded;
  const data = pixels.byteOffset === 0 && pixels.byteLength === pixels.buffer.byteLength ? pixels : Uint8Array.from(pixels);
  const worker = new Worker(new URL('./render-worker-entry.js', import.meta.url));
  const result = Promise.withResolvers<Buffer>();
  const abort = () => result.reject(signal?.reason);
  worker.once('message', (bytes: unknown) => {
    if (!(bytes instanceof Uint8Array)) result.reject(new TypeError('The image renderer returned invalid output bytes.'));
    else result.resolve(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  });
  worker.once('error', result.reject);
  worker.once('exit', () => result.reject(new Error('The image renderer exited before returning its output.')));
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  else {
    const request: RenderWorkerRequest = { decoded: { data, info: { width, height } }, target, settings, format, quality };
    try {
      try {
        if (data.buffer instanceof ArrayBuffer) worker.postMessage(request, [data.buffer]);
        else worker.postMessage(request);
      }
      catch (error) {
        // Sharp may return pixels backed by a native allocation that can only be cloned.
        if (failureProperty(error, 'name') !== 'DataCloneError') throw error;
        worker.postMessage(request);
      }
    } catch (error) { result.reject(error); }
  }
  const bytes = await withCleanup(() => result.promise, [
    () => signal?.removeEventListener('abort', abort),
    () => worker.terminate(),
  ], 'Image renderer cleanup failed.');
  signal?.throwIfAborted();
  return bytes;
}
