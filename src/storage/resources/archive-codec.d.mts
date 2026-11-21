export interface ArchiveCodec {
  HEAPU8: Uint8Array;
  UTF8ToString(pointer: number): string;
  _malloc(size: number): number;
  _free(pointer: number): void;
  _mm_create(token: number, size: number, zipOnly: number): number;
  _mm_open(state: number): number;
  _mm_free(state: number): void;
  _mm_error(state: number): number;
  _mm_rar4_independent(state: number): number;
  _mm_next(state: number): number;
  _mm_skip(state: number): number;
  _mm_format(state: number): number;
  _mm_key(state: number): number;
  _mm_size(state: number): number;
  _mm_directory(state: number): number;
  _mm_header_position(state: number): number;
  _mm_read(state: number, pointer: number, capacity: number): number;
}

export default function createArchiveCodec(options: {
  archiveRead(token: number, pointer: number, capacity: number, position: number): number;
}): Promise<ArchiveCodec>;
