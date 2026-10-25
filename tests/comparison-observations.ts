import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { parseLosslessJson } from '../src/core/json.js';

// Project only public JSON bodies. Preserve text/error bodies and the complete
// response envelope; fixture recordings and persisted Data are never rewritten.
export function publicJsonBody<Response extends { body: string; contentType?: string | null }>({ body, contentType, ...response }: Response) {
  return { ...response, contentType, body: contentType?.split(';')[0].trim().toLowerCase() === 'application/json'
    ? parseLosslessJson(body) : body };
}

// Keep both observations in TAP even when release comparison deliberately
// ignores a diagnostic representation. Never manufacture candidate values.
export function observeComparison(t: Pick<TestContext, 'diagnostic'>, label: string, candidate: unknown, reference: unknown) {
  t.diagnostic('comparison ' + JSON.stringify({ label, reference, candidate,
    diagnosticEqual: isDeepStrictEqual(candidate, reference) }, (_, value) =>
    typeof value === 'bigint' ? { int64: value.toString() } : value));
}

export function assertProjectedEqual<Candidate, Reference = Candidate>(t: Pick<TestContext, 'diagnostic'>, label: string, candidate: Candidate, reference: Reference,
  project: (value: NoInfer<Candidate | Reference>) => unknown = value => value) {
  observeComparison(t, label, candidate, reference);
  assert.deepEqual(project(candidate), project(reference), label);
}
