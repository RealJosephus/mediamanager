// Read only the selected system file's directories. No directory scanning or
// filename-to-family guesses. Table offsets in a TTC remain file-relative.
import { createHash } from 'node:crypto';

const unicode = new TextDecoder('utf-16be', { fatal: true });
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
type FontTables = ReadonlyMap<string, Buffer>;
interface FontDirectoryIdentity {
  collectionIndex: number | null;
  postscriptName?: string | null;
  nameTableSha256?: string;
}
function range(bytes: Buffer, offset: number, length: number) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > bytes.length) {
    throw new TypeError('Invalid system font directory range.');
  }
}
export function systemFontDirectories(bytes: Buffer) {
  range(bytes, 0, 12);
  const collection = bytes.toString('ascii', 0, 4) === 'ttcf';
  const count = collection ? bytes.readUInt32BE(8) : 1;
  if (!count) throw new TypeError('Empty system font collection.');
  if (collection) {
    if (![0x10000, 0x20000].includes(bytes.readUInt32BE(4))) throw new TypeError('Unsupported system font collection.');
    range(bytes, 12, count * 4 + (bytes.readUInt32BE(4) === 0x20000 ? 12 : 0));
  }
  return Array.from({ length: count }, (_, index) => {
    const offset = collection ? bytes.readUInt32BE(12 + index * 4) : 0; range(bytes, offset, 12);
    if (![0x10000, 0x4f54544f, 0x74727565, 0x74797031].includes(bytes.readUInt32BE(offset))) throw new TypeError('Unsupported system font format.');
    const count = bytes.readUInt16BE(offset + 4), tables = new Map<string, Buffer>(); range(bytes, offset + 12, count * 16);
    for (let i = 0; i < count; i++) {
      const record = offset + 12 + i * 16, tag = bytes.toString('ascii', record, record + 4);
      const start = bytes.readUInt32BE(record + 8), length = bytes.readUInt32BE(record + 12); range(bytes, start, length);
      if (tables.has(tag)) throw new TypeError('Duplicate system font table.');
      tables.set(tag, bytes.subarray(start, start + length));
    }
    return tables;
  });
}
function nameTable(tables: FontTables): Buffer {
  const bytes = tables.get('name');
  if (!bytes) throw new TypeError('The system font has no name table.');
  return bytes;
}
export function systemFontPostscriptNames(tables: FontTables) {
  const bytes = nameTable(tables), names = new Set<string>();
  range(bytes, 0, 6);
  const count = bytes.readUInt16BE(2), storage = bytes.readUInt16BE(4); range(bytes, 6, count * 12);
  for (let i = 0; i < count; i++) {
    const record = 6 + i * 12, platform = bytes.readUInt16BE(record), encoding = bytes.readUInt16BE(record + 2);
    if (bytes.readUInt16BE(record + 6) !== 6) continue;
    const length = bytes.readUInt16BE(record + 8), start = storage + bytes.readUInt16BE(record + 10); range(bytes, start, length);
    const value = bytes.subarray(start, start + length);
    if (platform === 0 || platform === 3 && [0, 1, 10].includes(encoding)) names.add(unicode.decode(value));
    else if (platform === 1 && encoding === 0 && value.every(byte => byte < 128)) names.add(value.toString('ascii'));
  }
  names.delete(''); return [...names];
}
export function selectSystemFontDirectory(bytes: Buffer, descriptor: FontDirectoryIdentity) {
  const directories = systemFontDirectories(bytes);
  let index = descriptor.collectionIndex;
  if (index === null) {
    const postscriptName = descriptor.postscriptName;
    if (!postscriptName) throw new TypeError('CoreText must identify the selected face by PostScript name.');
    const candidates = directories.map((tables, collectionIndex) => ({ collectionIndex,
      postscriptNames: systemFontPostscriptNames(tables), nameTableSha256: hash(nameTable(tables)) }));
    const matches = candidates.filter(value => descriptor.nameTableSha256 === undefined
      ? value.postscriptNames.includes(postscriptName) : value.nameTableSha256 === descriptor.nameTableSha256)
      .map(value => value.collectionIndex);
    if (matches.length !== 1) throw Object.assign(new Error('The selected CoreText face is not uniquely present in its system font file.'), { candidates });
    [index] = matches;
  }
  if (!Number.isInteger(index) || index < 0 || index >= directories.length) throw new TypeError('The system font face index is out of range.');
  const tables = directories[index], postscriptNames = systemFontPostscriptNames(tables);
  if (descriptor.nameTableSha256 !== undefined) {
    if (hash(nameTable(tables)) !== descriptor.nameTableSha256) throw new Error('The selected system font name table identity changed.');
  } else if (descriptor.postscriptName && !postscriptNames.includes(descriptor.postscriptName)) throw new Error('The selected system font PostScript identity changed.');
  return { collectionIndex: index, tables, postscriptNames };
}
