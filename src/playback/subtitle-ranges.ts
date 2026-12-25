import { createHash } from 'node:crypto';
import { StorageError } from '../storage/errors.js';
import { resolveRange } from '../storage/range.js';
import { isPgsFormat } from './subtitle-source.js';

export interface GraphicalRead {
  range?: string;
  ifRange?: string | string[];
}

export interface GraphicalRepresentation {
  tag: string;
  length: number;
  interval?: { first: number; last: number } | 'unsatisfied';
}

// Keep the validator with the immutable extraction, including when several
// readers join the same FFmpeg process. It covers the actual muxed bytes.
const tags = new WeakMap<Uint8Array, string>();

function interval(length: number, tag: string, { range, ifRange }: GraphicalRead): GraphicalRepresentation['interval'] {
  if (!range || ifRange !== undefined && (typeof ifRange !== 'string' || ifRange.trim() !== tag)) return;
  // PhysicalFile ignores invalid and multipart headers. A syntactically valid
  // request with no overlap gets 416 and the original representation length.
  const parts = /^bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/iu.exec(range);
  if (!parts || !parts[1] && !parts[2]) return;
  const start = BigInt(parts[1] || 0), end = BigInt(parts[2] || 0);
  if (start > 9223372036854775807n || end > 9223372036854775807n || parts[1] && parts[2] && end < start) return;
  if (!parts[1] && !end) return 'unsatisfied';
  try {
    const resolved = resolveRange(parts[1] ? { start, end: parts[2] ? end : null } : { suffix: end }, length);
    if (resolved) return { first: Number(resolved.start), last: Number(resolved.end) };
  } catch (error) {
    if (!(error instanceof StorageError) || error.code !== 'range-not-satisfiable') throw error;
  }
  return 'unsatisfied';
}

/** Copy only the requested portion. Neither an HTTP writer nor another
 * extraction caller can mutate the shared cache entry. */
export function copySubtitleBytes(bytes: Uint8Array, format?: string, read?: GraphicalRead):
  { bytes: Buffer; representation?: GraphicalRepresentation } {
  if (!read || !(isPgsFormat(format) || format?.toLowerCase() === 'mks')) return { bytes: Buffer.from(bytes) };
  let tag = tags.get(bytes);
  if (!tag) {
    tag = '"' + createHash('sha256').update(bytes).digest('hex') + '"';
    tags.set(bytes, tag);
  }
  const length = bytes.byteLength, selection = interval(length, tag, read);
  return {
    representation: { length, tag, interval: selection },
    bytes: selection === 'unsatisfied' ? Buffer.alloc(0)
      : Buffer.from(selection ? bytes.subarray(selection.first, selection.last + 1) : bytes),
  };
}
