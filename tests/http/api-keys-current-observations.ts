import { fixtureField, fixtureObject } from '../helpers/required-fixture.ts';
import { requireFixture } from '../helpers/required-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';


import assert from 'node:assert/strict';
import { MIMEType } from 'node:util';
import { dateTicks } from '../../src/library/records.js';
import { projectProblemTrace } from '../helpers/http-body-projection.ts';

const tokenFormat = /^[0-9a-f]{32}$/u;
const dateIdentity = (value: string) => {
  const match = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.(\d{1,7}))?Z?$/u.exec(value);
  assert.ok(match, 'A generated key date retains the native UTC format.');
  return `${match[1]}T${match[2]}.${(match[3] ?? '').padEnd(7, '0')}`;
};

export function normalizeKeyRows(rows: Array<{ Id?: unknown; DateCreated?: string; DateLastActivity?: unknown; Name?: unknown; AccessToken: string }>) {
  return rows.map((row) => ({ Id: Number(row.Id), DateCreated: row.DateCreated, DateLastActivity: row.DateLastActivity,
    Name: row.Name, AccessToken: row.AccessToken }));
}

export function projectKeyObservation(record: { before: Array<{ AccessToken: string }>; observations: Array<{ state: Array<{ AccessToken: string; DateCreated: string }>; started: unknown; completed: unknown; status: number; contentType: string | null; allow: string; json: unknown; body: unknown }>; name: unknown; after: Array<{ AccessToken: string; DateCreated: string; }> }) {
  const seeds = new Set(record.before.map((row) => row.AccessToken)), tokens = new Map<string, string>();
  const generated = new Map<string, { date: string; id: number }>();
  for (const observation of record.observations) for (const key of observation.state) {
    if (seeds.has(key.AccessToken) || generated.has(key.AccessToken)) continue;
    assert.match(key.AccessToken, tokenFormat, 'A generated API key has the public token format.');
    const id = generated.size, date = dateIdentity(key.DateCreated);
    const time = dateTicks(date + 'Z');
    assert.ok(time >= dateTicks(observation.started) && time <= dateTicks(observation.completed), 'Creation time belongs to the successful request.');
    generated.set(key.AccessToken, { date, id });
    tokens.set(key.AccessToken, '$key-' + id); tokens.set(key.AccessToken.toUpperCase(), '$key-' + id + '-uppercase');
  }
  const state = (rows: Array<{ AccessToken: string; }>) => normalizeKeyRows(rows).map((row) => {
    const current = generated.get(row.AccessToken);
    if (!current) return row;
    assert.equal(dateIdentity(requireFixture(row.DateCreated, "DateCreated")), current.date, 'The creation date stays bound to its key.');
    return { ...row, AccessToken: tokens.get(row.AccessToken), DateCreated: '$date-' + current.id };
  });
  const project = (observation: { state: { AccessToken: string; DateCreated: string }[]; started: unknown; completed: unknown; status: number; contentType: string | null; allow: string; json: unknown; body: unknown }) => {
    const value = projectProblemTrace(observation.json, observation.status);
    if (observation.status !== 200 || !value || typeof value !== 'object' || Array.isArray(value)) return value;
    assert.ok(observation.contentType, 'Expected a media type for the JSON response.');
    const camel = new MIMEType(observation.contentType).params.get('profile') === 'CamelCase',
      items = camel ? 'items' : 'Items', accessToken = camel ? 'accessToken' : 'AccessToken', dateCreated = camel ? 'dateCreated' : 'DateCreated';
    const projectKey = (entry: unknown) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const token = fixtureField(entry, accessToken), projected = { ...fixtureObject(entry) };
      const generatedKey = typeof token === 'string' ? generated.get(token) : undefined;
      const projectedToken = typeof token === 'string' ? tokens.get(token) : undefined;
      if (projectedToken !== undefined) projected[accessToken] = projectedToken;
      if (generatedKey && Object.hasOwn(entry, dateCreated)) {
        assert.equal(dateIdentity((fixtureValue(entry, dateCreated) as string)), generatedKey.date, 'The DTO creation date comes from its persisted key.');
        projected[dateCreated] = '$date-' + generatedKey.id;
      }
      return projected;
    };
    const entries = fixtureField(value, items);
    return Array.isArray(entries) ? { ...value, [items]: entries.map(projectKey) } : projectKey(value);
  };
  return { name: record.name, before: state(record.before), after: state(record.after),
    observations: record.observations.map((observation) => ({ status: observation.status, contentType: observation.contentType,
      allow: observation.allow!.split(',').map((value) => value.trim()).filter(Boolean).sort(),
      ...(observation.json == null ? { body: observation.body } : { json: project(observation) }), state: state(observation.state) })) };
}
