export interface SubtitleEventFields {
  style?: string;
  actor?: string;
  marginl?: string;
  marginr?: string;
  marginv?: string;
  effect?: string;
  layer?: number;
  comment?: boolean;
}

export type AssStyle = Readonly<Record<string, string | undefined>>;

export interface SubtitleCue {
  Id: string;
  Text: string;
  StartPositionTicks: bigint;
  EndPositionTicks: bigint;
  file?: SubtitleEventFields;
}

export interface SubtitleDocument {
  cues: SubtitleCue[];
  format: string;
  header?: string;
  footer?: string;
}

export interface SubtitleStream {
  Type?: string | number | null;
  Codec?: string | null;
  IsTextSubtitleStream?: boolean;
  IsExternal?: boolean | null;
  Path?: string | null;
}
