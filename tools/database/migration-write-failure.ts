import { failureProperty } from '../../src/core/operation-failure.js';

// Free space can change after approval. Keep the primary failure through
// cleanup and driver wrappers. Never return driver text, paths or SQL.
export function migrationWriteFailure(error: unknown) {
  const seen = new Set<unknown>();
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    const code = failureProperty(error, 'code');
    if (code === '53100') return 'postgres-full';
    if (code === 'ENOSPC' || code === 'EDQUOT' ||
      code === 'ERR_SQLITE_ERROR' && failureProperty(error, 'errcode') === 13) return 'storage-full';
    error = error.cause;
  }
  return 'operator';
}
