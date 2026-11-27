export function isGzipImage(bytes: Buffer) {
  return bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/** Recognize XML before handing an image to a native decoder, including BOM-less wide encodings. */
export function hasXmlImagePrefix(bytes: Buffer) {
  if (!bytes.length || bytes.length >= 16 && bytes.toString('latin1', 4, 8) === 'ftyp') return false;
  const [a, b, c, d] = bytes;
  if (a === 0xff && b === 0xfe || a === 0xfe && b === 0xff || a === 0 && b === 0 && c === 0xfe && d === 0xff) return true;
  const stride = a === 0 && b === 0 && c === 0 || b === 0 && c === 0 && d === 0 ? 4 : a === 0 || b === 0 ? 2 : 1;
  const bigEndian = a === 0;
  let index = a === 0xef && b === 0xbb && c === 0xbf ? 3 : 0;
  while (index + stride <= bytes.length) {
    const code = bigEndian ? bytes.readUIntBE(index, stride) : bytes.readUIntLE(index, stride);
    if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d && code !== 0x0c) return code === 0x3c;
    index += stride;
  }
  return false;
}
