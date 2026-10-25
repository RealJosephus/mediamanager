// CodePagesEncodingProvider mappings that WHATWG/ICU deliberately does not
// expose.  The strings are the pinned .NET decoder's byte 0x80..0xff table.
const singleByteHigh = Object.freeze({
  ibm850: 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙýÝ¯´­±‗¾¶§÷¸°¨·¹³²■ ',
  ibm852: 'ÇüéâäůćçłëŐőîŹÄĆÉĹĺôöĽľŚśÖÜŤťŁ×čáíóúĄąŽžĘę¬źČş«»░▒▓│┤ÁÂĚŞ╣║╗╝Żż┐└┴┬├─┼Ăă╚╔╩╦╠═╬¤đĐĎËďŇÍÎě┘┌█▄ŢŮ▀ÓßÔŃńňŠšŔÚŕŰýÝţ´­˝˛ˇ˘§÷¸°¨˙űŘř■ ',
  ibm855: 'ђЂѓЃёЁєЄѕЅіІїЇјЈљЉњЊћЋќЌўЎџЏюЮъЪаАбБцЦдДеЕфФгГ«»░▒▓│┤хХиИ╣║╗╝йЙ┐└┴┬├─┼кК╚╔╩╦╠═╬¤лЛмМнНоОп┘┌█▄Пя▀ЯрРсСтТуУжЖвВьЬ№­ыЫзЗшШэЭщЩчЧ§■ ',
  'x-mac-ce': 'ÄĀāÉĄÖÜáąČäčĆćéŹźĎíďĒēĖóėôöõúĚěü†°Ę£§•¶ß®©™ę¨≠ģĮįĪ≤≥īĶ∂∑łĻļĽľĹĺŅņŃ¬√ńŇ∆«»… ňŐÕőŌ–—“”‘’÷◊ōŔŕŘ‹›řŖŗŠ‚„šŚśÁŤťÍŽžŪÓÔūŮÚůŰűŲųÝýķŻŁżĢˇ',
});
const singleByteCharacters = new Map(Object.entries(singleByteHigh).map(([name, value]) => [name, [...value]]));

type NativeTextBytes = ArrayLike<number>;
type ByteOrderMark = [encoding: 'utf-32le' | 'utf-32be' | 'utf-16le' | 'utf-16be' | 'utf-8', bytes: number];

function utf32(bytes: Buffer, littleEndian: boolean, offset = 0) {
  let result = '';
  for (let index = offset; index < bytes.length; index += 4) {
    if (index + 4 > bytes.length) { result += '\ufffd'; break; }
    const scalar = littleEndian ? bytes.readUInt32LE(index) : bytes.readUInt32BE(index);
    result += scalar > 0x10ffff || scalar >= 0xd800 && scalar <= 0xdfff ? '\ufffd' : String.fromCodePoint(scalar);
  }
  return result;
}

function singleByte(bytes: Buffer, table: readonly string[]) {
  let result = '';
  for (const byte of bytes) result += byte < 0x80 ? String.fromCharCode(byte) : table[byte - 0x80];
  return result;
}

function hzGb2312(bytes: Buffer) {
  const gb18030 = new TextDecoder('gb18030');
  let result = '', shifted = false;
  for (let index = 0; index < bytes.length;) {
    const byte = bytes[index++];
    if (byte === 0x7e) {
      const next = bytes[index++];
      if (next === 0x7b) { shifted = true; continue; }
      if (next === 0x7d) { shifted = false; continue; }
      if (next === 0x7e) { result += '~'; continue; }
      if (next === 0x0a) continue;
      if (next === 0x0d && bytes[index] === 0x0a) { index++; continue; }
      result += '\ufffd';
      if (next === undefined) break;
      continue;
    }
    if (!shifted) { result += byte < 0x80 ? String.fromCharCode(byte) : '\ufffd'; continue; }
    const next = bytes[index++];
    if (next === undefined) { result += '\ufffd'; break; }
    if (byte < 0x21 || byte > 0x7e || next < 0x21 || next > 0x7e) { result += '\ufffd'; continue; }
    result += gb18030.decode(Uint8Array.of(byte | 0x80, next | 0x80));
  }
  return result;
}

function iso2022(bytes: Buffer, { designation, decoder }: { designation: Uint8Array; decoder: string }) {
  const textDecoder = new TextDecoder(decoder);
  let result = '', shifted = false, designated = false;
  for (let index = 0; index < bytes.length;) {
    const byte = bytes[index++];
    if (byte === 0x1b) {
      const sequence = bytes.subarray(index, index + designation.length);
      if (sequence.length === designation.length && sequence.every((value, offset) => value === designation[offset])) {
        designated = true; index += designation.length; continue;
      }
      result += '\ufffd'; continue;
    }
    if (byte === 0x0e) { shifted = true; continue; }
    if (byte === 0x0f) { shifted = false; continue; }
    if (!shifted) { result += byte < 0x80 ? String.fromCharCode(byte) : '\ufffd'; continue; }
    const next = bytes[index++];
    if (!designated || next === undefined || byte < 0x21 || byte > 0x7e || next < 0x21 || next > 0x7e) {
      result += '\ufffd'; continue;
    }
    result += textDecoder.decode(Uint8Array.of(byte | 0x80, next | 0x80));
  }
  return result;
}

function bom(bytes: Buffer): ByteOrderMark | null {
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0 && bytes[3] === 0) return ['utf-32le', 4];
  if (bytes.length >= 4 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0xfe && bytes[3] === 0xff) return ['utf-32be', 4];
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return ['utf-8', 3];
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return ['utf-16le', 2];
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return ['utf-16be', 2];
  return null;
}

/** Decode the pinned .NET code pages, with StreamReader BOM detection by default. */
export function decodeNativeTextEncoding(bytes: NativeTextBytes, encoding = 'utf-8', { detectBom = true } = {}) {
  const value = Buffer.isBuffer(bytes) ? bytes : bytes instanceof Uint8Array
    ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : Buffer.from(bytes);
  const marker = detectBom ? bom(value) : null;
  if (marker) {
    const [name, offset] = marker;
    if (name === 'utf-32le' || name === 'utf-32be') return utf32(value, name === 'utf-32le', offset);
    return new TextDecoder(name).decode(value);
  }
  const name = String(encoding).toLowerCase();
  // WHATWG aliases these labels to Windows-1252. Native playlist readers
  // instead retain Latin-1 controls and replace non-ASCII bytes with '?'.
  if (name === 'iso-8859-1' || name === 'latin1') return value.toString('latin1');
  if (name === 'iso-8859-9') {
    const changed: Readonly<Record<string, string>> = { Ð: 'Ğ', Ý: 'İ', Þ: 'Ş', ð: 'ğ', ý: 'ı', þ: 'ş' };
    return value.toString('latin1').replace(/[ÐÝÞðýþ]/gu, character => changed[character]);
  }
  if (name === 'us-ascii' || name === 'ascii') {
    let text = '';
    for (const byte of value) text += byte < 0x80 ? String.fromCharCode(byte) : '?';
    return text;
  }
  if (name === 'utf-32' || name === 'utf-32le') return utf32(value, true);
  if (name === 'utf-32be') return utf32(value, false);
  const table = singleByteCharacters.get(name);
  if (table) return singleByte(value, table);
  if (name === 'hz-gb-2312') return hzGb2312(value);
  if (name === 'iso-2022-kr') return iso2022(value, { designation: Uint8Array.of(0x24, 0x29, 0x43), decoder: 'euc-kr' });
  if (name === 'x-cp50227') return value.includes(0x1b) || value.includes(0x0e) || value.includes(0x0f)
    ? iso2022(value, { designation: Uint8Array.of(0x24, 0x29, 0x41), decoder: 'gb18030' })
    : new TextDecoder('gb18030').decode(value);
  return new TextDecoder(encoding, { ignoreBOM: !detectBom }).decode(value);
}

// StreamReader and File.ReadAllText default to UTF-8 while still allowing a
// BOM to select UTF-16/UTF-32. XML declarations cannot override the TextReader.
export function decodeNativeText(bytes: NativeTextBytes) { return decodeNativeTextEncoding(bytes, 'utf-8'); }
