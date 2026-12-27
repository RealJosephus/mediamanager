// A 720x480 HDMV display set followed by an explicit clear. Times are 90 kHz ticks.
export function bitmapCue(x = 80, start = 45000, end = 126000) {
  const segment = (time: number, type: number, payload = Buffer.alloc(0)) => {
    const header = Buffer.alloc(13);
    header.write('PG'); header.writeUInt32BE(time, 2); header.writeUInt32BE(time, 6);
    header[10] = type; header.writeUInt16BE(payload.length, 11);
    return Buffer.concat([header, payload]);
  };
  const composition = (count: number, sequence: number) => {
    const bytes = Buffer.alloc(count ? 19 : 11);
    bytes.writeUInt16BE(720); bytes.writeUInt16BE(480, 2); bytes[4] = 0x10;
    bytes.writeUInt16BE(sequence, 5); bytes[7] = count ? 0x80 : 0; bytes[10] = count;
    if (count) { bytes.writeUInt16BE(x, 15); bytes.writeUInt16BE(408, 17); }
    return bytes;
  };
  const windows = Buffer.from([1, 0, 0, 0, 0, 0, 0x02, 0xd0, 0x01, 0xe0]);
  const palette = Buffer.from([0, 0, 0, 16, 128, 128, 0, 1, 235, 128, 128, 255]);
  const width = 96, height = 28;
  const pixels = Buffer.alloc((width + 2) * height, 1);
  for (let row = 0; row < height; row++) pixels.fill(0, row * (width + 2) + width, (row + 1) * (width + 2));
  const picture = Buffer.alloc(11);
  picture[3] = 0xc0; picture.writeUIntBE(pixels.length + 4, 4, 3);
  picture.writeUInt16BE(width, 7); picture.writeUInt16BE(height, 9);
  return Buffer.concat([segment(start, 0x16, composition(1, 0)), segment(start, 0x17, windows),
    segment(start, 0x14, palette), segment(start, 0x15, Buffer.concat([picture, pixels])), segment(start, 0x80),
    segment(end, 0x16, composition(0, 1)), segment(end, 0x80)]);
}
