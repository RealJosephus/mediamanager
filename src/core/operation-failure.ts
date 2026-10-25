export function failureProperty(value: unknown, key: string): unknown {
  if (value == null) return undefined;
  const properties: Record<string, unknown> = Object(value);
  return properties[key];
}

/** Keep cleanup failures in order without replacing the original rejection. */
export function operationFailure(errors: readonly unknown[], fallback?: string): unknown {
  if (errors.length === 1) return errors[0];
  const primary = errors[0];
  const diagnostic = (key: string) => failureProperty(primary, key);
  let message = fallback;
  try { const value = diagnostic('message'); if (typeof value === 'string') message = value; }
  catch { /* Diagnostic getters cannot replace an operation failure. */ }
  const keys = ['code', 'status', 'statusCode'] as const;
  const failure: AggregateError & Partial<Record<(typeof keys)[number], unknown>> = new AggregateError(errors, message, { cause: primary });
  for (const key of keys) {
    try { const value = diagnostic(key); if (value !== undefined) failure[key] = value; }
    catch { /* The original rejection remains available in cause and errors. */ }
  }
  return failure;
}

/** Await each owned cleanup and report failures in operation order. */
export async function withCleanup<T>(operation: () => T, cleanups: Iterable<() => unknown>, fallback?: string): Promise<Awaited<T>> {
  let success: { value: Awaited<T> } | undefined;
  const errors: unknown[] = [];
  try { success = { value: await operation() }; } catch (error) { errors.push(error); }
  for (const cleanup of cleanups) try { await cleanup(); } catch (error) { errors.push(error); }
  if (errors.length || !success) throw operationFailure(errors, fallback);
  return success.value;
}
