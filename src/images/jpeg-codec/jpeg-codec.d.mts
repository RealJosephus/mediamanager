export interface JpegCodec {
  HEAPU8: Uint8Array;
  UTF8ToString(pointer: number): string;
  _malloc(length: number): number;
  _free(pointer: number): void;
  _mm_jpeg_decode(source: number, length: number, numerator: number): number;
  _mm_jpeg_succeeded(image: number): number;
  _mm_jpeg_width(image: number): number;
  _mm_jpeg_height(image: number): number;
  _mm_jpeg_pixels(image: number): number;
  _mm_jpeg_error(image: number): number;
  _mm_jpeg_free(image: number): void;
}

export default function createCodec(options: { wasmBinary: Uint8Array }): Promise<JpegCodec>;
