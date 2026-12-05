export type ResponseFields = Readonly<Record<string, unknown>>;

export function fields(value: unknown): ResponseFields {
  return Object(value);
}

export function requiredFields(value: unknown, property: string): ResponseFields {
  if (value == null) throw new TypeError(`Cannot read properties of ${value} (reading '${property}')`);
  return fields(value);
}

export function responseArray(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new TypeError('Schedules Direct returned an invalid array.');
  return value;
}

export function responseIterable(value: unknown): Iterable<unknown> {
  return typeof value === 'string' ? value : responseArray(value);
}

export function responseText(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('Schedules Direct returned an invalid string.');
  return value;
}

export function optionalResponseText(value: unknown): string | undefined {
  return value == null ? undefined : responseText(value);
}
