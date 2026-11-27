import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fontCollectionFaces } from '../font-collection.js';
import { readCollageFontFace } from '../collage-fonts.js';
import { selectSystemFontDirectory } from './sfnt.js';
import type { FontStyle } from '../collage-fonts.js';
import type { FontResolution, GlyphDrawOptions, SystemFontFace } from './contracts.js';

type SelectedFontFace = SystemFontFace & { family: string };
export interface SelectedSystemFonts {
  platform: NodeJS.Platform;
  defaultFace: SelectedFontFace | null;
  probes: readonly { codepoint: number; face: SelectedFontFace | null }[];
  fallbackFaces: readonly (SelectedFontFace | null)[];
  files: readonly string[];
  configurationFiles: readonly string[];
  libraryFiles: readonly string[];
  locale?: string;
}
export interface LoadedSystemFontFace extends SystemFontFace {
  collectionIndex: number;
  bytes: Buffer;
  sourceSha256: string;
  sourceBytes: number;
  postscriptNames: readonly string[];
  tableHashes: Readonly<Record<string, string>>;
  fileStyle: Readonly<FontStyle>;
  containsGlyphs(text: unknown): boolean;
  glyphForCodepoint(codepoint: number | undefined): number;
}
export interface CanvasSystemFontFace extends LoadedSystemFontFace {
  canvasFamily: string;
}

export const collageFontProbes = Object.freeze([0x9e21, 0x96de, 0x30ce, 0xac01, 0x1f4a9, 0x5d6, 0x64a]);
let resolution: Promise<SelectedSystemFonts> | undefined;
const files = new Map<string, Promise<{ bytes: Buffer; sha256: string }>>();
const faces = new Map<string, Promise<LoadedSystemFontFace>>();
const registrations = new Map<string, Promise<CanvasSystemFontFace>>();
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const faceKey = (face: SystemFontFace) => JSON.stringify([face.path, face.collectionIndex, face.postscriptName ?? null,
  face.weight, face.width, face.slant, face.namedInstance ?? 0, face.simulations ?? 0, face.nameTableSha256 ?? null, face.variations ?? []]);

function validateFace(face: SystemFontFace): asserts face is SelectedFontFace {
  if (!path.isAbsolute(face.path) || !face.family) throw new Error('The system font resolver returned an incomplete font identity.');
}

/** Resolve the actual OS policy once. Importing this module loads no FFI. */
export function resolveCollageSystemFonts(): Promise<SelectedSystemFonts> {
  if (!resolution) {
    const pending = (async () => {
      const { default: koffi } = await import('koffi');
      let result: FontResolution;
      if (process.platform === 'win32') result = (await import('./win32.js')).resolveWindowsFonts(koffi, collageFontProbes);
      else if (process.platform === 'darwin') result = (await import('./darwin.js')).resolveDarwinFonts(koffi, collageFontProbes);
      else if (process.platform === 'linux') result = (await import('./linux.js')).resolveLinuxFonts(koffi, collageFontProbes);
      else throw new Error(`System collage fonts are unsupported on ${process.platform}.`);
      const selected = [result.defaultFace, ...result.probes.map(row => row.face)], unique = new Map<string, SelectedFontFace>();
      const frozen = (face: SystemFontFace | null): SelectedFontFace | null => {
        if (face === null) return null;
        validateFace(face);
        const key = faceKey(face);
        const existing = unique.get(key);
        if (existing) return existing;
        const value = Object.freeze(face);
        unique.set(key, value);
        return value;
      };
      const defaultFace = frozen(result.defaultFace);
      const probes = Object.freeze(result.probes.map(row => Object.freeze({ codepoint: row.codepoint, face: frozen(row.face) })));
      return Object.freeze({ platform: process.platform, defaultFace, probes,
        fallbackFaces: Object.freeze([...probes.flatMap(row => row.face ? [row.face] : []), defaultFace]),
        files: Object.freeze([...new Set(selected.filter(face => face !== null).map(face => face.path))].sort()),
        configurationFiles: Object.freeze([...(result.configurationFiles ?? [])].sort()),
        libraryFiles: Object.freeze([...(result.libraryFiles ?? [])].sort()),
        ...(result.locale === undefined ? {} : { locale: result.locale }) });
    })();
    resolution = pending;
    void pending.catch(() => { if (resolution === pending) resolution = undefined; });
  }
  return resolution;
}

/** Read only a selected face. Duplicate probes share the read and parsed cmap. */
export function loadCollageSystemFace(face: SystemFontFace): Promise<LoadedSystemFontFace>;
export function loadCollageSystemFace(face: SystemFontFace | null | undefined): Promise<LoadedSystemFontFace | null>;
export function loadCollageSystemFace(face: SystemFontFace | null | undefined): Promise<LoadedSystemFontFace | null> {
  if (!face) return Promise.resolve(null);
  const key = faceKey(face);
  const existing = faces.get(key);
  if (existing) return existing;
  const pending = (async () => {
    if (face.namedInstance) throw new Error('Named variable-font instances are not yet supported by the collage renderer.');
    let readPending = files.get(face.path);
    if (!readPending) {
      const read = readFile(face.path).then(bytes => ({ bytes, sha256: hash(bytes) }));
      readPending = read;
      files.set(face.path, read);
      void read.catch(() => { if (files.get(face.path) === read) files.delete(face.path); });
    }
    const source = await readPending, directory = selectSystemFontDirectory(source.bytes, face);
    let bytes = source.bytes;
    if (bytes.toString('ascii', 0, 4) === 'ttcf') {
      let index = 0;
      for (const candidate of fontCollectionFaces(bytes)) {
        if (index++ === directory.collectionIndex) { bytes = candidate; break; }
      }
    }
    const metadata = readCollageFontFace(bytes);
    // CoreText's public family/PS aliases are separate from its file's names.
    // That path is bound to the exact OS-returned name table by the selector.
    if (face.nameTableSha256 === undefined && (face.family === null || !metadata.families.includes(face.family))) {
      throw new Error('The resolved system family is not present in its selected font file.');
    }
    const tableHashes = Object.fromEntries(['name', 'cmap', 'hmtx', 'maxp'].map(tag => {
      const table = directory.tables.get(tag);
      if (!table) throw new TypeError(`The selected system font has no ${tag} table.`);
      return [tag, hash(table)];
    }));
    return Object.freeze({ ...face, collectionIndex: directory.collectionIndex, bytes, sourceSha256: source.sha256,
      sourceBytes: source.bytes.length, postscriptNames: Object.freeze(directory.postscriptNames), tableHashes: Object.freeze(tableHashes),
      fileStyle: Object.freeze({ weight: metadata.weight, width: metadata.width, slant: metadata.slant }),
      containsGlyphs: metadata.containsGlyphs, glyphForCodepoint: metadata.glyphForCodepoint });
  })();
  faces.set(key, pending);
  void pending.catch(() => { if (faces.get(key) === pending) faces.delete(key); });
  return pending;
}

/** Register only a needed face under an unambiguous private Canvas family. */
export function registerCollageSystemFace(face: SystemFontFace): Promise<CanvasSystemFontFace>;
export function registerCollageSystemFace(face: SystemFontFace | null | undefined): Promise<CanvasSystemFontFace | null>;
export function registerCollageSystemFace(face: SystemFontFace | null | undefined): Promise<CanvasSystemFontFace | null> {
  if (!face) return Promise.resolve(null);
  const key = faceKey(face);
  const existing = registrations.get(key);
  if (existing) return existing;
  const pending = (async () => {
    const loaded = await loadCollageSystemFace(face), { GlobalFonts } = await import('@napi-rs/canvas');
    const canvasFamily = 'MediaManager Collage ' + hash(key);
    if (!GlobalFonts.register(loaded.bytes, canvasFamily)) throw new Error('Canvas could not register the selected system font face.');
    return Object.freeze({ ...loaded, canvasFamily });
  })();
  registrations.set(key, pending);
  void pending.catch(() => { if (registrations.get(key) === pending) registrations.delete(key); });
  return pending;
}

/** Draw explicit system glyphs; text shaping and fallback remain the caller's work. */
export async function drawCollageSystemGlyphs(face: SystemFontFace, options: GlyphDrawOptions) {
  if (process.platform !== 'darwin') throw new Error('Direct system glyph drawing is available only on macOS.');
  await requireSelectedFace(face);
  const { default: koffi } = await import('koffi');
  return (await import('./darwin.js')).drawDarwinGlyphs(koffi, face, options);
}

export async function measureCollageSystemGlyphs(face: SystemFontFace, glyphs: readonly number[], size: number) {
  if (process.platform !== 'darwin') throw new Error('Direct system glyph measurement is available only on macOS.');
  await requireSelectedFace(face);
  const { default: koffi } = await import('koffi');
  return (await import('./darwin.js')).measureDarwinGlyphs(koffi, face, glyphs, size);
}

async function requireSelectedFace(face: SystemFontFace) {
  const selected = await resolveCollageSystemFonts();
  if (!face || !selected.fallbackFaces.some(candidate => candidate && faceKey(candidate) === faceKey(face))) {
    throw new TypeError('System glyph drawing requires an actually selected collage face.');
  }
}
