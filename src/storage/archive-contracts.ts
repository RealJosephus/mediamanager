export interface ArchiveEntry {
  key: string | null;
  size: number;
  isDirectory?: boolean;
}

export interface ArchiveWorkerData {
  filename: string;
  size: number;
  zipOnly?: boolean;
  maxEntryBytes?: number;
  maxEntries?: number;
}

export interface ArchiveDirectoryMessage {
  entries: ArchiveEntry[];
  comment: Uint8Array | readonly number[];
}

export function archiveRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
