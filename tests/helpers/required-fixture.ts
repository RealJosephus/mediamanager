import assert from 'node:assert/strict';

/** Require a specific member of the test input before using or deliberately mutating it. */
export function requireFixture<T>(value: T | null | undefined, name: string): T {
  assert.ok(value != null, 'Missing test fixture: ' + name);
  return value;
}

type FixtureKey = string | number;
type KnownKeys<Value> = Value extends readonly unknown[] ? keyof Value | `${number}` : Value extends unknown ? keyof Value : never;
type DeclaredMember<Value, Key extends FixtureKey> = Value extends unknown
  ? Key extends keyof Value ? Value[Key]
    : Value extends readonly (infer Element)[] ? Key extends `${number}` ? Element | undefined : undefined : undefined
  : never;
type Member<Value, Key extends FixtureKey> = Key extends KnownKeys<Value> ? DeclaredMember<Value, Key> : unknown;
type AtPath<Value, Keys extends readonly FixtureKey[]> = number extends Keys['length'] ? unknown
  : Keys extends readonly [infer Key extends FixtureKey, ...infer Rest extends FixtureKey[]]
    ? AtPath<Member<Value, Key>, Rest> : Value;
type FixtureRecord<Value> = [Extract<Value, object>] extends [never] ? Record<string, unknown> : Extract<Value, object> & Record<string, unknown>;
type FixtureElement<Value> = [Extract<Value, readonly unknown[]>] extends [never] ? unknown
  : Value extends readonly (infer Element)[] ? Element : never;

function fixtureMember(value: unknown, path: readonly FixtureKey[]): unknown {
  for (const key of path) {
    if (value == null) return undefined;
    value = Reflect.get(Object(value), key);
  }
  return value;
}

export function fixtureObject<Value, const Keys extends FixtureKey[]>(value: Value, ...path: Keys): FixtureRecord<AtPath<Value, Keys>>;
export function fixtureObject(value: unknown, ...path: FixtureKey[]): Record<string, unknown> {
  value = fixtureMember(value, path);
  assert.ok(value !== null && typeof value === 'object', 'Expected an object in the observed fixture');
  return value as Record<string, unknown>;
}

export function fixtureArray<Value, const Keys extends FixtureKey[]>(value: Value, ...path: Keys): Array<FixtureElement<NonNullable<AtPath<Value, Keys>>>>;
export function fixtureArray(value: unknown, ...path: FixtureKey[]): unknown[] {
  value = fixtureMember(value, path);
  assert.ok(Array.isArray(value), 'Expected an array in the observed fixture');
  return value;
}

export function fixtureString(value: unknown, ...path: FixtureKey[]): string {
  value = fixtureMember(value, path);
  assert.ok(typeof value === 'string', 'Expected a string in the observed fixture');
  return value;
}

export function fixtureNumber(value: unknown, ...path: FixtureKey[]): number {
  value = fixtureMember(value, path);
  assert.ok(typeof value === 'number', 'Expected a number in the observed fixture');
  return value;
}

export function fixtureValue<Value, const Keys extends FixtureKey[]>(value: Value, ...path: Keys): AtPath<Value, Keys>;
export function fixtureValue(value: unknown, ...path: FixtureKey[]): unknown {
  for (const key of path) value = (value as Record<FixtureKey, unknown>)[key];
  return value;
}

export function fixtureField<Value, Key extends string>(value: Value, name: Key): Member<Value, Key>;
export function fixtureField(value: unknown, name: string): unknown {
  return fixtureMember(value, [name]);
}

export function fixtureRows<Value, const Keys extends FixtureKey[]>(value: Value, ...path: Keys): Array<FixtureRecord<FixtureElement<NonNullable<AtPath<Value, Keys>>>>>;
export function fixtureRows(value: unknown, ...path: FixtureKey[]): Record<string, unknown>[] {
  const rows = fixtureArray(value, ...path);
  for (const row of rows) fixtureObject(row);
  return rows as Record<string, unknown>[];
}

export function fixtureBoolean(value: unknown, ...path: FixtureKey[]): boolean {
  value = fixtureMember(value, path);
  assert.ok(typeof value === 'boolean', 'Expected a boolean in the observed fixture');
  return value;
}

/** Narrow the configured root while retaining the option object's live paths. */
export function requireProgramDataPath<Options extends { programDataPath?: string }>(
  options: Options,
): Options & { programDataPath: string } {
  requireFixture(options.programDataPath, 'program data path');
  return options as Options & { programDataPath: string };
}
