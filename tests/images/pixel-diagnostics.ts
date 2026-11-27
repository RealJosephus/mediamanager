export function pixelDifference(actual: Buffer<ArrayBuffer | SharedArrayBuffer>, expected: ArrayLike<number>) {
  const result = { actualBytes: actual.length, expectedBytes: expected.length, differentRgbBytes: 0, differentAlphaBytes: 0, firstDifferences: [] as Array<{ offset: number; actual: unknown; expected: unknown; }> };
  for (let offset = 0; offset < Math.min(actual.length, expected.length); offset++) if (actual[offset] !== expected[offset]) {
    if (offset % 4 === 3) result.differentAlphaBytes++;
    else result.differentRgbBytes++;
    if (result.firstDifferences.length < 16) result.firstDifferences.push({ offset, actual: actual[offset], expected: expected[offset] });
  }
  return result;
}
