export function errorObservation(value: unknown) {
  return observe(value, new Set());
}

function observe(value: unknown, ancestors: Set<object>): unknown {
  if (!(value instanceof Error) && !Array.isArray(value)) return value;
  if (ancestors.has(value)) return { circular: true };
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map(entry => observe(entry, ancestors));
    return Object.fromEntries([...new Set(['name', ...Object.getOwnPropertyNames(value)])]
      .map(key => [key, observe(Reflect.get(value, key), ancestors)] as const));
  } finally { ancestors.delete(value); }
}

type Outcome<Value> = { value: Value; error?: never } | { error: unknown; value?: never };

/** Keep the original result or rejection, including primitive rejection reasons. */
export function outcome<Value>(operation: Value): Promise<Outcome<Awaited<Value>>> {
  return Promise.resolve(operation).then(value => ({ value }), (error: unknown) => ({ error }));
}
