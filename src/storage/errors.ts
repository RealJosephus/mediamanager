export const StorageErrorCode = Object.freeze({
  NOT_FOUND: 'not-found', NOT_DIRECTORY: 'not-directory', IS_DIRECTORY: 'is-directory',
  PERMISSION_DENIED: 'permission-denied', AUTHENTICATION_REQUIRED: 'authentication-required',
  VERSION_CHANGED: 'version-changed', RATE_LIMITED: 'rate-limited', TIMEOUT: 'timeout',
  UNAVAILABLE: 'unavailable', NOT_SUPPORTED: 'not-supported', CANCELLED: 'cancelled',
  INVALID_PATH: 'invalid-path', INVALID_RESPONSE: 'invalid-response',
  INCOMPLETE_LISTING: 'incomplete-listing', RANGE_NOT_SATISFIABLE: 'range-not-satisfiable',
  ALREADY_EXISTS: 'already-exists', CLOSED: 'closed',
});

export class StorageError extends Error {
  declare code: string;
  declare details: Readonly<Record<string, unknown>>;

  constructor(code: string, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

export function checkAbort(signal?: AbortSignal | null): void {
  if (signal?.aborted) throw Object.assign(new StorageError('cancelled', 'Storage operation was cancelled.'), { cause: signal.reason });
}

/** Interrupt only the current read. Its producer still owns and joins the original promise during shutdown. */
export async function waitForStorageRead<T>(
  read: T | PromiseLike<T>, signal: AbortSignal, cancellation: () => unknown
): Promise<Awaited<T>> {
  // The promise executor installs the listener synchronously.
  let abort!: () => void;
  try {
    const interrupted = new Promise<never>((_, reject) => {
      abort = () => reject(cancellation());
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
    return await Promise.race([read, interrupted]);
  } finally { signal.removeEventListener('abort', abort); }
}

export function requireCapability<Capability extends string>(
  adapter: { capabilities?: Readonly<Partial<Record<Capability, unknown>>> | null }, capability: Capability
): void {
  if (!adapter.capabilities?.[capability]) {
    throw new StorageError('not-supported', `Storage does not support ${capability}.`);
  }
}
