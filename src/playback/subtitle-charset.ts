import { detectNativeCharset } from '../core/native-charset.js';
import { decodeNativeTextEncoding } from '../core/native-text.js';

/** Normalize recognized external text without changing its stored source. */
export function normalizeSubtitleBytes(input: Uint8Array) {
  const bytes = Buffer.from(input);
  const detected = detectNativeCharset(bytes, { stream: true }).details?.[0];
  // Subtitle delivery uses the first detector result without a confidence
  // threshold. UTF-8/ASCII and no-result inputs retain their original bytes.
  if (!detected || ['ascii', 'us-ascii', 'utf-8'].includes(detected.name.toLowerCase())) {
    return bytes;
  }
  return Buffer.from(decodeNativeTextEncoding(bytes, detected.encoding ?? 'utf-8'));
}

export function decodeSubtitleBytes(input: Uint8Array) {
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(normalizeSubtitleBytes(input));
}

const samiEncoding = /(<meta\b[^>]*?\bcharset\s*=\s*['"]?\s*)([\w.-]+)/giu;

/** A SAMI document keeps its own charset declaration. A UTF-8 conversion
 * must update it too, or document readers will decode the text twice. */
export function normalizeSamiDocument(input: Uint8Array) {
  const head = Buffer.from(input.subarray(0, 16384)).toString('latin1');
  const declared = head.split(/<body\b/iu, 1)[0].matchAll(samiEncoding).next().value?.[2];
  let text: string | undefined;
  if (declared) {
    // The native reader gives a byte-order mark priority over a label.
    try { text = decodeNativeTextEncoding(input, declared); }
    catch (error) { if (!(error instanceof RangeError)) throw error; }
  }
  text ??= decodeSubtitleBytes(input);
  const prefix = text.slice(0, 16384).split(/<body\b/iu, 1)[0];
  return Buffer.from(prefix.replace(samiEncoding, '$1utf-8') + text.slice(prefix.length));
}
