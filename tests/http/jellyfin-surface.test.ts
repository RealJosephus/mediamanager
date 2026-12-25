import assert from 'node:assert/strict';
import test from 'node:test';
import declared from '../../src/http/resources/jellyfin-contract.json' with { type: 'json' };
import type { apiDocument } from '../../src/http/api-docs.js';
import type { apiContract } from '../../src/http/api-models.js';
import { freshInstance } from '../helpers/fresh-instance.ts';

export const requiredValidationServices = ['postgres'];

type Description = ReturnType<typeof apiDocument>;
type Operation = Description['paths'][string][string];

function shape(route: string) {
  const [method, path] = route.split(' ');
  return method.toUpperCase() + ' ' + path.toLowerCase().replace(/\{\w+\}/gu, '{}');
}

// Compare the independent controller projection to a newly started server
// with its own plugin installation, rather than a list of hardcoded URLs.
test('a default instance registers and publishes the designated Jellyfin controller surface', async t => {
  const state = await freshInstance(t);
  const response = await fetch(state.origin + '/media/api-docs/openapi.json');
  assert.equal(response.status, 200);
  const spec = await response.json() as Description;
  const live = new Set(state.runtime!.implementedRoutes.map(shape));
  const documented = new Map<string, Operation>();
  const problems: string[] = [];
  for (const [path, methods] of Object.entries(spec.paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      const key = shape(method + ' ' + path);
      if (documented.has(key)) problems.push('Ambiguous route ' + key);
      documented.set(key, operation);
    }
  }
  let parameters = 0;
  const contracts: Record<string, ReturnType<typeof apiContract>> = declared.routes;
  for (const [route, contract] of Object.entries(contracts)) {
    const operation = documented.get(route);
    if (!live.has(route)) problems.push('Missing handler ' + route);
    if (!operation) {
      problems.push('Missing description ' + route);
      continue;
    }
    const query = new Set(operation.parameters.filter(entry => entry.in === 'query').map(entry => entry.name));
    for (const name of Object.keys(contract.query ?? {})) {
      if (!query.has(name)) problems.push('Missing query parameter ' + route + ' ' + name);
      parameters++;
    }
    const slots = operation.parameters.filter(entry => entry.in === 'path');
    if (slots.length !== (route.match(/\{\}/gu)?.length ?? 0) || slots.some(slot => !slot.required)) {
      problems.push('Incorrect path parameters ' + route);
    }
  }
  t.diagnostic(JSON.stringify({ controllers: Object.keys(declared.routes).length, parameters, live: live.size }));
  assert.deepEqual(problems, []);
  assert.deepEqual(state.errors, []);
});
