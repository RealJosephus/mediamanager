import { isDeepStrictEqual } from 'node:util';

interface Normalization {
  path: readonly (string | number)[];
  reason: string;
  normalize(value: unknown): unknown;
}

interface Difference {
  path: string[];
  kind: 'value' | 'missing';
  reference: unknown;
  candidate: unknown;
}

function record(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

// Values are compared as observed; every normalization must name its path and reason.
export function compareObservations(reference: unknown, candidate: unknown, { rules = [] }: { rules?: readonly Normalization[] } = {}) {
  const left = structuredClone(reference), right = structuredClone(candidate);
  for (const rule of rules) {
    if (!rule.reason || !Array.isArray(rule.path) || !rule.path.length || typeof rule.normalize !== 'function') {
      throw new TypeError('Normalization requires an explicit path, reason, and function.');
    }
    for (const root of [left, right]) {
      let parent = root;
      for (const key of rule.path.slice(0, -1)) {
        if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent, key)) throw new Error('Missing normalization path: ' + rule.path.join('.'));
        parent = Reflect.get(parent, key);
      }
      const key = rule.path[rule.path.length - 1];
      if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent, key)) throw new Error('Missing normalization field: ' + key);
      Reflect.set(parent, key, rule.normalize(Reflect.get(parent, key)));
    }
  }
  const differences: Difference[] = [];
  function compare(a: unknown, b: unknown, path: string[]) {
    if (isDeepStrictEqual(a, b)) return;
    if (record(a) && record(b) || Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        const first: unknown = Reflect.get(a, key), second: unknown = Reflect.get(b, key);
        if (!Object.hasOwn(a, key) || !Object.hasOwn(b, key)) {
          differences.push({ path: [...path, key], kind: 'missing', reference: first, candidate: second });
        } else compare(first, second, [...path, key]);
      }
    } else differences.push({ path, kind: 'value', reference: a, candidate: b });
  }
  compare(left, right, []);
  return { equal: differences.length === 0, differences, normalizations: rules.map(({ path, reason }) => ({ path, reason })) };
}
