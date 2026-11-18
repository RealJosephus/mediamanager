import type { LosslessJsonValue } from '../../src/core/json.js';

export interface ScanScenario {
  Name: string;
  Libraries: Array<{ Name: string; Locations: string[]; CollectionType?: string | null }>;
  Directories: string[];
  InitialDirectories: string[];
  RemoveDirectories: string[];
  Warmup: boolean;
  Fanout: number;
  Fault: { Kind: string; Path: string; AtOccurrence: number; AfterCommitPath?: string | null } | null;
  Cancel: { Channel: string; Path: string; Progress: number } | null;
}

type ScanRow = Record<string, LosslessJsonValue>;
export type ScanItem = ScanRow & { Id: string; Type: string; Path: string | null };
export interface ScanObservation {
  Exception: string | null;
  Cancelled: boolean;
  ScanRunning: boolean;
  Roots: Record<string, LosslessJsonValue>;
  Sql: { result: Record<string, ScanRow[]> & { BaseItems: ScanItem[] } };
  Trace: Array<{ action: string; detail: Record<string, LosslessJsonValue> }>;
  ResolverTypes: string[];
  MetadataServiceTypes: string[];
}
export interface ScanReader {
  actualBaseItemRepositoryReader: boolean;
  actualSqliteSource: boolean;
  results: Array<{ Name: string; Id: string; Path: string; IsRoot: boolean; virtualChildren: number; serializedData: string }>;
}
export interface ScanAssembly {
  name: string;
  path: string;
  sha256: string;
}
