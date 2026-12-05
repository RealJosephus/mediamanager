import { parentPort } from 'node:worker_threads';
import { encodeRenderedImage } from './renderer.js';
import { isImageOutputFormat } from './options.js';
import type { RenderWorkerRequest } from './render-worker.js';

const port = parentPort;
if (!port) throw new TypeError('Image rendering requires a worker port.');
function validateRequest(value: unknown): asserts value is RenderWorkerRequest {
  const message: Readonly<Record<string, unknown>> = Object(value);
  const decoded: Readonly<Record<string, unknown>> = Object(message.decoded);
  const info: Readonly<Record<string, unknown>> = Object(decoded.info);
  const target: Readonly<Record<string, unknown>> = Object(message.target);
  const settings: Readonly<Record<string, unknown>> = Object(message.settings);
  if (!(decoded.data instanceof Uint8Array || decoded.data instanceof Uint8ClampedArray)
    || typeof info.width !== 'number' || typeof info.height !== 'number'
    || typeof target.Width !== 'number' || typeof target.Height !== 'number'
    || message.settings === null || typeof message.settings !== 'object'
    || (settings.BackgroundColor != null && typeof settings.BackgroundColor !== 'string')
    || (settings.ForegroundLayer != null && typeof settings.ForegroundLayer !== 'string')
    || (settings.UnplayedCount != null && typeof settings.UnplayedCount !== 'number')
    || (settings.PercentPlayed != null && typeof settings.PercentPlayed !== 'number')
    || (settings.Blur != null && typeof settings.Blur !== 'number')
    || !isImageOutputFormat(message.format) || (message.quality !== undefined && typeof message.quality !== 'number')) {
    throw new TypeError('Invalid image render worker input.');
  }
}

const request = await new Promise<unknown>(resolve => port.once('message', resolve));
validateRequest(request);
const { decoded, target, settings, format, quality } = request;
const bytes = await encodeRenderedImage(decoded, target, settings, format, quality);
// The encoder can return memory owned by a native library.
const output = Uint8Array.from(bytes);
port.postMessage(output, [output.buffer]);
