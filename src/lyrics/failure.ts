type FailureFields = Partial<Record<'code' | 'status' | 'statusCode', unknown>>;

export function lyricFailure(reasons: readonly unknown[], message: string): unknown {
  if (reasons.length === 1) return reasons[0];
  const primary = reasons[0], error: AggregateError & FailureFields = new AggregateError(reasons, message, { cause: primary });
  if (primary !== null && (typeof primary === 'object' || typeof primary === 'function')) {
    const fields: Readonly<Record<string, unknown>> = Object(primary);
    for (const name of ['code', 'status', 'statusCode'] as const) {
      try { if (name in primary) error[name] = fields[name]; } catch { }
    }
  }
  return error;
}
