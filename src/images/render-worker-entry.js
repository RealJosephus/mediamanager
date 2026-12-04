import { parentPort } from 'node:worker_threads';
import { encodeRenderedImage } from './renderer.js';

const request = await new Promise(resolve => parentPort.once('message', resolve));
const { decoded, target, settings, format, quality } = request;
const bytes = await encodeRenderedImage(decoded, target, settings, format, quality);
// The encoder can return memory owned by a native library.
const output = Uint8Array.from(bytes);
parentPort.postMessage(output, [output.buffer]);
