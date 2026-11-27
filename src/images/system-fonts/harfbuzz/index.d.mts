export class Blob {
  constructor(data: Uint8Array);
}

export class Face {
  constructor(blob: Blob, index: number);
  readonly upem: number;
}

export class Font {
  constructor(face: Face);
  setScale(xScale: number, yScale: number): void;
  glyphHAdvance(glyphId: number): number;
}

interface GlyphInfo {
  codepoint: number;
  cluster: number;
  flags: number;
}

interface GlyphPosition {
  xAdvance: number;
  yAdvance: number;
  xOffset: number;
  yOffset: number;
}

export class Buffer {
  addText(text: string): void;
  guessSegmentProperties(): void;
  getGlyphInfos(): GlyphInfo[];
  getGlyphPositions(): GlyphPosition[];
  reset(): void;
}

export function shape(font: Font, buffer: Buffer): void;
