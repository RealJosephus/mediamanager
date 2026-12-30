import { hasMediaTransform, isAmbiguousMediaType, matchesMediaValidator } from '@mediamanager/proxy';
import type { StorageHeaders } from './contracts.js';
import { StorageError } from './errors.js';

export type ExactInteger = bigint | number | string;
type SuffixRange = { suffix: bigint; start?: never; end?: never };
export type ClosedByteRange = { start: bigint; end: bigint; suffix?: never };
export type ByteRange = SuffixRange | ClosedByteRange | { start: bigint; end?: null; suffix?: never };
export type NormalizedByteRange = SuffixRange | { start: bigint; end: bigint | null; suffix?: never };
export type ByteRangeInput = { start: ExactInteger; end?: ExactInteger | null; suffix?: never }
  | { suffix: ExactInteger; start?: never; end?: never };

export function isMultipartResponse(value: string | readonly string[] | null | undefined): boolean {
  const type = typeof value === 'string' ? value : value?.join(',');
  return /(?:^|,)\s*multipart\//iu.test(type ?? '');
}

/** Node can hide a second Content-Type in its projected headers. Inspect
 * headersDistinct first, or the complete field returned by Fetch. */
export function isSinglePartResponse(value: string | readonly string[] | null | undefined): boolean {
  const type = typeof value === 'string' ? value : value?.length === 1 ? value[0] : undefined;
  return (value == null || type !== undefined) && !isAmbiguousMediaType(type) && !/^multipart\//iu.test(type ?? '');
}

/** Use the original headers (IncomingMessage.headersDistinct on Node).
 * A projected dictionary can silently discard the second ETag or date. */
export function validMediaVersion(headers: Headers | StorageHeaders, validator?: string): boolean {
  if (headers instanceof Headers) return matchesMediaValidator(validator, headers);
  const version = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || !['etag', 'last-modified'].includes(name.toLowerCase())) continue;
    if (typeof value !== 'string' && value.length !== 1) return false;
    version.append(name, typeof value === 'string' ? value : value[0]);
  }
  return matchesMediaValidator(validator, version);
}

/** Check the upstream headers before an adapter projects its public response fields.
 * A transformed body cannot satisfy offsets in the original file. */
export function isTransformedResponse(headers: Headers | StorageHeaders): boolean {
  if (headers instanceof Headers) return hasMediaTransform(headers);
  const media = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || !name.toLowerCase().startsWith('x-stream-')) continue;
    media.append(name, typeof value === 'string' ? value : value.join(','));
  }
  return hasMediaTransform(media);
}

export function singleRange(value?: string): ByteRange | undefined {
  if (value === undefined) return undefined;
  const match = /^bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(value);
  if (!match || !match[1] && !match[2]) throw new StorageError('not-supported', 'Only a single byte range is supported.');
  if (!match[1]) {
    if (BigInt(match[2]) === 0n) throw new StorageError('range-not-satisfiable', 'The suffix range is empty.');
    return { suffix: BigInt(match[2]) };
  }
  const start = BigInt(match[1]);
  if (!match[2]) return { start };
  const end = BigInt(match[2]);
  if (end < start) throw new StorageError('range-not-satisfiable', 'The range is reversed.');
  return { start, end };
}

export function unsignedInteger(value: unknown, label = 'value'): bigint {
  if (typeof value === 'bigint' && value >= 0n) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^(0|[1-9]\d*)$/u.test(value)) return BigInt(value);
  throw new TypeError(`${label} must be an exact nonnegative integer.`);
}

export function normalizeRange(range?: { suffix?: unknown; start?: unknown; end?: unknown } | null): NormalizedByteRange | null {
  if (range == null) return null;
  if (range.suffix !== undefined) {
    if (range.start !== undefined || range.end !== undefined) throw new TypeError('Suffix and offset ranges cannot be combined.');
    const suffix = unsignedInteger(range.suffix, 'suffix');
    if (suffix === 0n) throw new TypeError('A suffix range must have positive length.');
    return { suffix };
  }
  const start = unsignedInteger(range.start, 'start');
  const end = range.end == null ? null : unsignedInteger(range.end, 'end');
  if (end !== null && end < start) throw new TypeError('The range end precedes its start.');
  return { start, end };
}

export function rangeHeader(requested?: ByteRangeInput | null): string | undefined {
  const range = normalizeRange(requested);
  if (!range) return undefined;
  return range.suffix !== undefined ? `bytes=-${range.suffix}` : `bytes=${range.start}-${range.end ?? ''}`;
}

export function resolveRange(requested: ByteRangeInput | null | undefined, length: ExactInteger): ClosedByteRange | null {
  const range = normalizeRange(requested);
  const size = unsignedInteger(length, 'size');
  if (!range) return size === 0n ? null : { start: 0n, end: size - 1n };
  if (size === 0n || (range.start !== undefined && range.start >= size)) {
    throw new StorageError('range-not-satisfiable', 'The requested range is outside the object.', { totalSize: size });
  }
  if (range.suffix !== undefined) return { start: range.suffix >= size ? 0n : size - range.suffix, end: size - 1n };
  return { start: range.start, end: range.end === null || range.end >= size ? size - 1n : range.end };
}

export function parseContentRange(value?: string | null): ClosedByteRange & { totalSize: bigint | null } {
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/iu.exec(value ?? '');
  if (!match) throw new StorageError('invalid-response', 'The backend returned an invalid byte range.');
  const start = BigInt(match[1]);
  const end = BigInt(match[2]);
  const totalSize = match[3] === '*' ? null : BigInt(match[3]);
  if (end < start || (totalSize !== null && end >= totalSize)) {
    throw new StorageError('invalid-response', 'The backend returned an inconsistent byte range.');
  }
  return { start, end, totalSize };
}

/** Some storage hosts cap open-ended reads. A reader can continue at
 * end + 1 only when it has verified the same file and knows its size.
 * Closed windows and suffixes still require the complete resolved span. */
export function matchesStorageRange(requested: NormalizedByteRange, actual: ReturnType<typeof parseContentRange>,
  headers: Headers | StorageHeaders, ifRange?: string | string[]): boolean {
  const { start, end, totalSize } = actual;
  if (ifRange !== undefined && (typeof ifRange !== 'string' || !validMediaVersion(headers, ifRange))) return false;
  if (totalSize === null) {
    // Without a total, a short window cannot be distinguished from an
    // upstream cap. Only an explicit, fully satisfied span proves its end.
    return requested.suffix === undefined && start === requested.start && end === requested.end;
  }
  const expected = resolveRange(requested, totalSize);
  return !!expected && start === expected.start && (end === expected.end
    || requested.end === null && ifRange !== undefined && end < expected.end);
}
