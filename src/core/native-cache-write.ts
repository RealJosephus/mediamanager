/** Produce an OpenWrite-style overwrite from the start of the existing file. */
export function nativeCacheWriteBytes(serialized: string, previous: Buffer | undefined) {
  const prefix = Buffer.from(serialized, 'utf8');
  return previous && previous.length > prefix.length
    ? Buffer.concat([prefix, previous.subarray(prefix.length)]) : prefix;
}
