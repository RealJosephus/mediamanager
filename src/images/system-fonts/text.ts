// Shaping follows SkiaSharp.HarfBuzz 3.119.4 SKShaper (MIT): the actual
// selected font's OpenType tables, a 512-unit scale and guessed properties.
// Font selection and grapheme fallback belong to the collage caller.
import { createCanvas, ImageData } from '@napi-rs/canvas';
import { loadCollageSystemFace, registerCollageSystemFace, measureCollageSystemGlyphs, drawCollageSystemGlyphs } from './index.js';
import type { SKRSContext2D } from '@napi-rs/canvas';
import type { GlyphPoint, SystemFontFace } from './contracts.js';
import type { CanvasSystemFontFace, LoadedSystemFontFace } from './index.js';
import type { Blob, Buffer as ShapingBuffer, Face, Font } from './harfbuzz/index.mjs';

type TextDirection = 'ltr' | 'rtl';
type HarfBuzz = typeof import('./harfbuzz/index.mjs');
interface Shaper {
  hb: HarfBuzz;
  blob: Blob;
  source: Face;
  font: Font;
  metrics: Font;
  buffer: ShapingBuffer;
  loaded: LoadedSystemFontFace;
}
export interface ShapedCollageText {
  glyphs: readonly number[];
  clusters: readonly (number | undefined)[];
  positions: readonly GlyphPoint[];
  width: number;
}
const shaping = new WeakMap<SystemFontFace, Promise<Shaper>>();
const canvasFaces = new WeakMap<SystemFontFace, Promise<{ registered: CanvasSystemFontFace; context: SKRSContext2D }>>();
let harfbuzz: Promise<HarfBuzz> | undefined;
async function shaper(face: SystemFontFace) {
  const existing = shaping.get(face);
  if (existing) return existing;
  const pending = (async () => {
    // AAT is required for system emoji sequences and Arabic fonts on macOS.
    if (!harfbuzz) {
      const hbPending = import('./harfbuzz/index.mjs');
      harfbuzz = hbPending;
      void hbPending.catch(() => { if (harfbuzz === hbPending) harfbuzz = undefined; });
    }
    const hb = await harfbuzz;
    const loaded = await loadCollageSystemFace(face), blob = new hb.Blob(loaded.bytes), source = new hb.Face(blob, 0);
    // hbjs 1.6.3's hb_font_create installs OpenType functions by default.
    const font = new hb.Font(source), metrics = new hb.Font(source), buffer = new hb.Buffer();
    font.setScale(512, 512); metrics.setScale(source.upem, source.upem);
    // Native SKShaper does not propagate the OS drawing font's variations.
    // Keep one reusable buffer per selected face; calls below are synchronous.
    return { hb, blob, source, font, metrics, buffer, loaded };
  })();
  shaping.set(face, pending);
  void pending.catch(() => { if (shaping.get(face) === pending) shaping.delete(face); });
  return pending;
}
async function canvasFace(face: SystemFontFace) {
  const existing = canvasFaces.get(face);
  if (existing) return existing;
  const pending = (async () => {
    const registered = await registerCollageSystemFace(face);
    return { registered, context: createCanvas(1, 1).getContext('2d') };
  })();
  canvasFaces.set(face, pending);
  void pending.catch(() => { if (canvasFaces.get(face) === pending) canvasFaces.delete(face); });
  return pending;
}
const cssFont = (face: SystemFontFace, size: number, family: string | null) => `${face.slant === 1 ? 'italic ' : face.slant === 2 ? 'oblique ' : ''}${face.weight} ${size}px ${JSON.stringify(family)}`;

/** Raw scalar advances, including glyph zero; never apply Canvas fallback. */
export async function measureCollageText(face: SystemFontFace, text: string, size: number) {
  const loaded = await loadCollageSystemFace(face), scalars = [...text], glyphs = scalars.map(value => loaded.glyphForCodepoint(value.codePointAt(0)));
  if (process.platform === 'darwin') {
    const measured = await measureCollageSystemGlyphs(face, glyphs, size);
    return { width: measured.advances.reduce((sum, value) => sum + value.x, 0), xHeight: measured.xHeight, glyphs,
      advances: measured.advances.map(value => value.x), font: cssFont(face, size, face.family) };
  }
  const hinted = process.platform === 'linux';
  const metrics = glyphs.includes(0) || !hinted ? await shaper(face) : null;
  const { registered, context } = await canvasFace(face), font = cssFont(face, size, registered.canvasFamily);
  context.font = font;
  const xHeight = context.measureText('x').actualBoundingBoxAscent;
  const ppem = hinted ? Math.max(1, Math.round(size)) : size;
  if (hinted) context.font = cssFont(face, ppem, registered.canvasFamily);
  const advances = glyphs.map((glyph, index) => {
    // DirectWrite's default metrics are design advances. FreeType uses an
    // integer ppem and hinted advances; an absent scalar must stay glyph zero.
    const raw = metrics && (!hinted || glyph === 0) ? metrics.metrics.glyphHAdvance(glyph) * ppem / metrics.source.upem
      : context.measureText(scalars[index]).width;
    return hinted ? Math.round(raw) * (size < 1 ? size : 1) : raw;
  });
  return { width: advances.reduce((sum, value) => sum + value, 0), xHeight, glyphs, advances, font };
}

/** Return actual glyph IDs and positioned origins; do not add a bidi pass. */
export async function shapeCollageText(face: SystemFontFace, text: string, size: number, x = 0, y = 0, direction: TextDirection = 'ltr'): Promise<ShapedCollageText> {
  const { hb, font, buffer } = await shaper(face);
  const clusters = new Map<number, number>(); let utf16 = 0, utf8 = 0;
  for (const scalar of text) { clusters.set(utf16, utf8); utf16 += scalar.length; utf8 += Buffer.byteLength(scalar); }
  clusters.set(utf16, utf8);
  try {
    buffer.addText(text); buffer.guessSegmentProperties(); hb.shape(font, buffer);
    const infos = buffer.getGlyphInfos(), offsets = buffer.getGlyphPositions(), scalar = Math.fround;
    const scale = scalar(scalar(size) / 512), startX = scalar(x);
    let cursorX = startX, cursorY = scalar(y);
    const positions = offsets.map(value => {
      const point = { x: scalar(cursorX + scalar(value.xOffset * scale)), y: scalar(cursorY - scalar(value.yOffset * scale)) };
      cursorX = scalar(cursorX + scalar(value.xAdvance * scale)); cursorY = scalar(cursorY + scalar(value.yAdvance * scale));
      return point;
    });
    const width = scalar(cursorX - startX);
    return { glyphs: infos.map(value => value.codepoint), clusters: infos.map(value => clusters.get(value.cluster)),
      positions: positions.map(point => ({ x: direction === 'rtl' ? scalar(point.x - width) : point.x, y: point.y })), width };
  } finally { buffer.reset(); }
}

/** Draw one already selected run. Mac uses its public system glyph backend. */
export async function drawCollageText(context: SKRSContext2D, face: SystemFontFace, text: string, size: number, x: number, y: number,
  direction: TextDirection, shaped: ShapedCollageText) {
  if (process.platform === 'darwin') {
    const drawing = await drawCollageSystemGlyphs(face, { glyphs: shaped.glyphs, positions: shaped.positions,
      size, width: context.canvas.width, height: context.canvas.height });
    const pixels = new Uint8ClampedArray(drawing.pixels);
    for (let offset = 0; offset < pixels.length; offset += 4) {
      const alpha = pixels[offset + 3];
      for (let channel = 0; channel < 3; channel++) pixels[offset + channel] = alpha ? Math.round(pixels[offset + channel] * 255 / alpha) : 0;
    }
    const layer = createCanvas(drawing.width, drawing.height);
    layer.getContext('2d').putImageData(new ImageData(pixels, drawing.width, drawing.height), 0, 0);
    context.drawImage(layer, 0, 0);
    return { backend: 'coretext-glyphs', identity: drawing.identity };
  }
  const { registered } = await canvasFace(face);
  context.font = cssFont(face, size, registered.canvasFamily);
  context.direction = direction; context.textAlign = direction === 'rtl' ? 'right' : 'left';
  context.textBaseline = 'alphabetic'; context.fillStyle = '#ffffff';
  context.fillText(text, x, y);
  return { backend: 'canvas-text', font: context.font };
}
