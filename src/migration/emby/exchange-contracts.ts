import type { SQLOutputValue } from 'node:sqlite';
import type { ProviderId } from './format.js';
import type { ProviderConflict } from './provider-ids.js';

export type ExchangeEndpoint = 'emby' | 'jellyfin';
export type ExchangeStatus = 'conflict' | 'external' | 'inferred' | 'missing' | 'origin-only' | 'requires-action' | 'retained';
export interface ProviderEditReceipt { id: string; provider: string }
export interface ProviderEndpointReceipt { instanceId: string; itemId: string; values: ProviderId[]; previous: ProviderId[] }
export interface ProviderComparison { source: ProviderEndpointReceipt; target: ProviderEndpointReceipt }
export interface ProviderConflictReceipt extends ProviderEditReceipt, ProviderComparison { firstSeen: ProviderComparison }
export interface ProviderReceipts { conflicts: ProviderConflictReceipt[]; targetEdits: ProviderEditReceipt[] }

export type ExchangeReport = (status: ExchangeStatus, kind: string, id: string | null | undefined,
  field: string, reason: unknown, evidence?: ProviderConflict) => void;
export type RetainFieldBaseline = (key: string, field: string) => void;
export type RetainRowBaseline = (key: string) => void;
export type NativeRow = Record<string, SQLOutputValue>;

export interface ExchangeStream extends Record<string, unknown> {
  StreamIndex: number | null;
  StreamType: number | null;
}

export interface ExchangeChapter extends Record<string, unknown> {
  ChapterIndex: number | null;
}

export interface ExchangeRow extends Record<string, unknown> {
  Chapters?: ExchangeChapter[] | null;
  Providers?: ProviderId[] | null;
  Streams?: ExchangeStream[] | null;
}
export type ExchangeEntry = [key: string, value: ExchangeRow];
export interface ExchangeImage {
  Path: SQLOutputValue;
  DateModified: string | null;
  ImageType: string | undefined;
  Width: number;
  Height: number;
}
export interface ExchangePerson {
  Id: string | null | undefined;
  Name: SQLOutputValue;
  Role: SQLOutputValue;
  Type: string | null;
}
export type NamedRelation = 'Artists' | 'AlbumArtists' | 'Genres' | 'Studios' | 'Tags';
export interface ItemRecord extends ExchangeRow, Record<NamedRelation, SQLOutputValue[]> {
  type: string | null;
  Members: (string | null | undefined)[];
  People: ExchangePerson[];
  PhysicalFolders?: (string | null | undefined)[];
  Chapters: ExchangeChapter[];
  Providers: ProviderId[];
  Images: ExchangeImage[];
  LockedFields: string[];
  Streams: ExchangeStream[];
}

export type ExchangeRows = ReadonlyMap<string, ExchangeRow>;
export interface ExchangeChange {
  key: string;
  value: ExchangeRow | null;
  fields: string[];
}
