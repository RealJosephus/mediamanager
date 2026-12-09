// Server subset of zip.js. Its upstream declarations also describe browser-only DOM types.
export class Reader<Input> {
  constructor(value: Input);
  size: number;
  readUint8Array(index: number, length: number): Promise<Uint8Array> | Uint8Array;
}

export class Uint8ArrayWriter {
  constructor(defaultBufferSize?: number);
}

export interface FileEntry {
  directory: false;
  filename: string;
  uncompressedSize: number;
  getData(writer: Uint8ArrayWriter, options?: { signal?: AbortSignal; checkSignature?: boolean }): Promise<Uint8Array>;
}

export class ZipReader<Input> {
  constructor(reader: Reader<Input>, options?: { useWebWorkers?: boolean });
  getEntriesGenerator(): AsyncGenerator<FileEntry | { directory: true; filename: string }, boolean>;
  close(): Promise<void>;
}
