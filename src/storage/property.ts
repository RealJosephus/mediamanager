/** Read an external property without assuming the value or its property types. */
export function readProperty(value: unknown, key: string): unknown {
  if (value == null) return undefined;
  const record: Readonly<Record<string, unknown>> = Object(value);
  return record[key];
}
