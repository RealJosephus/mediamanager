import type { FontStyle } from '../collage-fonts.js';

export type FontKoffi = typeof import('koffi').default;
export type FontPointer = bigint | null;

export interface FontVariation {
  axis: number;
  value: number;
}

export interface SystemFontFace extends FontStyle {
  path: string;
  collectionIndex: number | null;
  family: string | null;
  postscriptName?: string | null;
  nameTableSha256?: string;
  namedInstance?: number;
  simulations?: number;
  variations?: readonly FontVariation[];
}

export interface FontResolution {
  defaultFace: SystemFontFace | null;
  probes: readonly { codepoint: number; face: SystemFontFace | null }[];
  configurationFiles?: readonly string[];
  libraryFiles?: readonly string[];
  locale?: string;
}

export interface GlyphPoint {
  x: number;
  y: number;
}

export interface GlyphDrawOptions {
  glyphs: readonly number[];
  positions: readonly GlyphPoint[];
  size: number;
  width: number;
  height: number;
}
