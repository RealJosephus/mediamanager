import assert from 'node:assert/strict';
import path from 'node:path';
import { parsePasswordHash, verifyPasswordHash } from '../../../../src/core/password.js';
import { parseLosslessJson } from '../../../../src/core/json.js';
import { tableDefinition } from '../../../../src/database/model.js';
import { fixtureRows, fixtureString, requireFixture } from '../../../helpers/required-fixture.ts';

export interface PinFileObservation {
  name: string;
  directory: boolean;
  text?: string;
  bytesBase64?: string;
  readOnly?: boolean;
}

export interface ResetHttpObservation {
  status: number;
  contentType: string | null;
  allow: string;
  started: string;
  finished: string;
  body?: string;
  json: unknown;
  hasJson?: boolean;
  files: PinFileObservation[];
}

type Snapshot = Record<string, Array<Record<string, unknown>>>;

export interface ResetObservation {
  name: string;
  ProgramData: string;
  before: Snapshot;
  beforeFiles?: PinFileObservation[];
  after: Snapshot;
  observations: ResetHttpObservation[];
  events: unknown;
  catalogs: unknown;
  passwordChecks: Array<{ id: string; changed: boolean; initialMatches: boolean; pinMatches: string[] }>;
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const wire = (value: unknown) => parseLosslessJson(JSON.stringify(value, (_key, value) => typeof value === 'bigint' ? JSON.rawJSON(value.toString()) : value));
const pinPattern = /^[0-9A-F]{2}(?:-[0-9A-F]{2}){3}$/u;
const publicValue = (value: unknown) => {
  if (!isJsonObject(value) || !Object.hasOwn(value, 'traceId')) return value;
  assert.ok(typeof value.traceId === 'string' && value.traceId.length > 0);
  return { ...value, traceId: '<trace>' };
};

export function allowedMethods(value: unknown) {
  assert.ok(typeof value === 'string');
  if (value === '') return [];
  const methods = value.split(',').map(method => method.replace(/^[\t ]+|[\t ]+$/gu, ''));
  for (const method of methods) assert.match(method, /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u);
  assert.equal(new Set(methods).size, methods.length);
  return methods.sort();
}

export function normalizeSnapshot(snapshot: Snapshot) {
  return wire(Object.fromEntries(Object.entries(snapshot).map(([table, rows]) => [table, rows.map(row => {
    const value = { ...row };
    for (const column of tableDefinition(table).columns) if (column.clrType === 'bool') {
      const stored = value[column.name];
      assert.ok(stored === true || stored === false || stored === 0 || stored === 1);
      value[column.name] = stored === true || stored === 1;
    }
    return value;
  })])));
}

export async function projectResetObservation(row: ResetObservation) {
  const generated = new Set<string>();
  // Interpret the observation's path syntax, including Windows recordings on Unix.
  const observedPath = /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(row.ProgramData) ? path.win32 : path.posix;
  assert.ok(observedPath.isAbsolute(row.ProgramData), row.ProgramData);
  const root = observedPath.resolve(row.ProgramData);
  const rooted = (filename: unknown) => {
    assert.ok(typeof filename === 'string' && observedPath.isAbsolute(filename), String(filename));
    assert.equal(observedPath.relative(root, observedPath.dirname(observedPath.resolve(filename))), '', filename);
    return '<instance>/' + observedPath.basename(filename);
  };
  const expiration = (text: unknown, observation: ResetHttpObservation | null) => {
    assert.ok(typeof text === 'string');
    const request = requireFixture(observation, 'PIN generation request');
    const value = Date.parse(text), start = Date.parse(request.started), end = Date.parse(request.finished);
    assert.ok(Number.isFinite(value) && value >= start + 1_800_000 - 1 && value <= end + 1_800_000 + 1, text);
    return '<expiration>';
  };
  for (const observation of row.observations) for (const file of observation.files) {
    if (file.directory) continue;
    let value: unknown;
    if (file.text === undefined) continue;
    try { value = JSON.parse(file.text); } catch (error) { if (error instanceof SyntaxError) continue; throw error; }
    if (isJsonObject(value) && typeof value.PinFile === 'string' && typeof value.ExpirationDate === 'string' && typeof value.Pin === 'string'
      && Math.abs(Date.parse(value.ExpirationDate) - Date.parse(observation.started) - 1_800_000) < 60_000) {
      assert.match(value.Pin, pinPattern); assert.equal(observedPath.basename(value.PinFile), file.name);
      rooted(value.PinFile); expiration(value.ExpirationDate, observation); generated.add(value.Pin);
    }
  }
  const pin = (value: string) => generated.has(value) ? '<generated-pin>'
    : [...generated].some(original => original.replaceAll('-', '') === value) ? '<generated-pin-compact>' : value;
  const files = (values: PinFileObservation[], observation: ResetHttpObservation | null) => values.map(file => {
    if (file.directory) return { ...file };
    const { bytesBase64, ...original } = file;
    if (file.text === undefined) return original;
    let content: unknown;
    try { content = JSON.parse(file.text); } catch (error) { if (error instanceof SyntaxError) return original; throw error; }
    if (isJsonObject(content) && typeof content.Pin === 'string' && generated.has(content.Pin)) {
      content = { ...content, Pin: pin(content.Pin), PinFile: rooted(content.PinFile), ExpirationDate: expiration(content.ExpirationDate, observation) };
    }
    const { text, ...attributes } = original;
    return { ...attributes, content };
  }).sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  const before = normalizeSnapshot(row.before), after = normalizeSnapshot(row.after);
  const afterUsers = fixtureRows(after, 'Users');
  for (const user of fixtureRows(before, 'Users')) {
    const hash = parsePasswordHash(user.Password);
    assert.equal(hash.id, 'PBKDF2-SHA512'); assert.equal(hash.parameters.get('iterations'), '210000');
    assert.equal(hash.salt.length, 16); assert.equal(hash.hash.length, 64);
    assert.equal(await verifyPasswordHash(hash, 'initial password'), true);
    const id = fixtureString(user, 'Id');
    const current = requireFixture(afterUsers.find(value => value.Id === id), 'user after reset');
    const checks = requireFixture(row.passwordChecks.find(value => value.id === id.replaceAll('-', '').toLowerCase()), 'reset password checks');
    assert.equal(checks.changed, current.Password !== user.Password);
    if (!checks.changed) { assert.equal(checks.initialMatches, true); current.Password = '<initial-hash>'; }
    else {
      const changed = parsePasswordHash(current.Password);
      assert.equal(changed.id, 'PBKDF2-SHA512'); assert.equal(changed.parameters.get('iterations'), '210000');
      assert.equal(changed.salt.length, 16); assert.equal(changed.hash.length, 64);
      assert.ok(checks.pinMatches.length > 0);
      for (const requested of checks.pinMatches) assert.equal(await verifyPasswordHash(changed, requested), true);
      current.Password = '<changed-hash>';
    }
    user.Password = '<initial-hash>';
  }
  return { name: row.name, before, beforeFiles: files(row.beforeFiles ?? [], null), after, events: row.events, catalogs: row.catalogs,
    passwordChecks: row.passwordChecks.map(checks => ({ ...checks, pinMatches: checks.pinMatches.map(pin) })),
    observations: row.observations.map(observation => {
      let body = observation.json;
      if (isJsonObject(body) && body.Action === 'PinCode') body = { ...body, PinFile: rooted(body.PinFile), PinExpirationDate: expiration(body.PinExpirationDate, observation) };
      const hasJson = observation.hasJson ?? (observation.json !== null);
      return { status: observation.status, contentType: observation.contentType, allow: allowedMethods(observation.allow),
        hasJson, body: hasJson ? publicValue(body) : observation.body, files: files(observation.files, observation) };
    }) };
}
