import { parentPort } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import createCodec from './jpeg-codec.mjs';
import type { JpegCodec } from './jpeg-codec.mjs';
import type { JpegWorkerReply } from './index.js';

const port = parentPort;
if (!port) throw new TypeError('JPEG decoding requires a worker port.');
port.once('message', async (request: unknown) => {
  let codec: JpegCodec | undefined, source: number | undefined, image: number | undefined;
  try {
    const { bytes, numerator }: Readonly<Record<string, unknown>> = Object(request);
    if (!(bytes instanceof Uint8Array) || typeof numerator !== 'number') throw new TypeError('Invalid JPEG worker input.');
    codec = await createCodec({ wasmBinary: await readFile(new URL('./jpeg-codec.wasm', import.meta.url)) });
    source = codec._malloc(bytes.length);
    if (!source) throw new Error('JPEG input allocation failed.');
    codec.HEAPU8.set(bytes, source);
    image = codec._mm_jpeg_decode(source, bytes.length, numerator);
    if (!image || !codec._mm_jpeg_succeeded(image))
      throw new Error(image ? codec.UTF8ToString(codec._mm_jpeg_error(image)) : 'JPEG decoder allocation failed.');
    const width = codec._mm_jpeg_width(image), height = codec._mm_jpeg_height(image), start = codec._mm_jpeg_pixels(image);
    const pixels = new Uint8Array(codec.HEAPU8.subarray(start, start + width * height * 4));
    const message: JpegWorkerReply = { pixels, width, height };
    port.postMessage(message, [pixels.buffer]);
  } catch (error) {
    const message: JpegWorkerReply = { error: { message: error instanceof Error ? error.message : String(error) } };
    port.postMessage(message);
  } finally {
    if (image) codec?._mm_jpeg_free(image);
    if (source) codec?._free(source);
    port.close();
  }
});
