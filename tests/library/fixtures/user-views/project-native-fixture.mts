import type { BinaryLike } from 'node:crypto';
import { validationFileUrl } from '../../../../tools/validation/paths.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

// Development-only projection. Never copies accounts, password hashes or tokens.
// Pass the preserved native-run-v4 directory; ordinary tests use the projection.
const source = path.resolve(process.argv[2]);
const destination = validationFileUrl('./', import.meta.url);
const sha256 = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
interface SourceState { database: Record<string, Record<string, unknown>[]>; filesystem: Record<string, { entries: Array<{ type: string }> }> }
interface IndexedState { database: Record<string, number[]>; filesystem: SourceState['filesystem'] }
const names = ['summary.json', 'stages.json', 'case-stages.json', 'native-http.json', 'server-configuration.json', 'actors.json'] as const;
type SourceName = (typeof names)[number];
const sourceFiles: Record<string, { sha256: string; bytes: number; semanticSha256?: string }> = {};
const original: Partial<Record<SourceName, unknown>> = {};
function isSourceName(name: string): name is SourceName { return names.some(value => value === name); }
for (const name of [...names, 'input.json', 'record-native.mjs', 'initial.db']) {
  const bytes = await readFile(path.join(source, name));
  sourceFiles[name] = { sha256: sha256(bytes), bytes: bytes.length };
  if (isSourceName(name)) {
    original[name] = JSON.parse(bytes.toString('utf8'));
    sourceFiles[name].semanticSha256 = sha256(JSON.stringify(original[name]));
  }
}
assert.equal((original['summary.json'] as Record<string, unknown>).fixtureSha256, sourceFiles['input.json']!.sha256);
assert.equal((original['summary.json'] as Record<string, unknown>).recorderSha256, sourceFiles['record-native.mjs']!.sha256);
const forbidden = new Set(['Password', 'PasswordHash', 'AccessToken', 'ApiKey', 'AuthenticationInfos', 'Users', 'Permissions', 'Preferences']);
function checkSecrets(value: unknown) {
  if (value && typeof value === 'object') for (const [key, entry] of Object.entries(value)) {
    assert.ok(!forbidden.has(key), `Authentication material is excluded: ${key}`);
    checkSecrets(entry);
  }
}
checkSecrets(original);
// Intern whole rows and snapshots without dropping or normalizing any value.
const rows: Record<string, Record<string, unknown>[]> = {}, rowIndexes: Record<string, Map<string, number>> = {};
const states: IndexedState[] = [], stateIndexes = new Map<string, number>();
function internState(state: SourceState): number {
  const database = Object.fromEntries(Object.entries(state.database).map(([table, entries]) => {
    const tableRows = rows[table] ??= [], indexes = rowIndexes[table] ??= new Map<string, number>();
    return [table, entries.map(row => {
      const key = JSON.stringify(row), existing = indexes.get(key);
      if (existing !== undefined) return existing;
      const index = tableRows.length; tableRows.push(row); indexes.set(key, index); return index;
    })] as const;
  }));
  const encoded = { database, filesystem: state.filesystem }, key = JSON.stringify(encoded);
  const known = stateIndexes.get(key); if (known !== undefined) return known;
  const index = states.length; states.push(encoded); stateIndexes.set(key, index); return index;
}
function isState(value: unknown): value is SourceState {
  return typeof value === 'object' && value !== null && 'database' in value && 'filesystem' in value;
}
const stages = original['stages.json'] as Record<string, unknown>;
const cases = original['case-stages.json'] as Array<{ name: string; endpoint: string; before: SourceState; after: SourceState }>;
const projection = { schemaVersion: 1, rows, states,
  stages: Object.fromEntries(Object.entries(stages).map(([key, value]) => [key, isState(value) ? { state: internState(value) } : { value }] as const)),
  caseStages: cases.map(stage => ({ ...stage, before: internState(stage.before), after: internState(stage.after) })),
  http: original['native-http.json'], configuration: original['server-configuration.json'], actors: original['actors.json'],
  summary: original['summary.json'] };
const expanded = states.map(state => ({ database: Object.fromEntries(Object.entries(state.database)
  .map(([table, indexes]) => [table, indexes.map(index => rows[table][index])] as const)), filesystem: state.filesystem }));
assert.deepEqual(Object.fromEntries(Object.entries(projection.stages).map(([key, entry]) => [key, 'state' in entry && entry.state !== undefined ? expanded[entry.state] : entry.value] as const)), original['stages.json']);
assert.deepEqual(projection.caseStages.map((stage) => ({ ...stage, before: expanded[stage.before], after: expanded[stage.after] })), original['case-stages.json']);
for (const state of expanded) for (const domain of Object.values(state.filesystem)) {
  assert.ok(domain.entries.every(entry => entry.type === 'directory'), 'This fixture has no initial or generated file payloads.');
}
const bytes = gzipSync(JSON.stringify(projection), { level: 9 });
await writeFile(validationFileUrl('native-contract.json.gz', destination), bytes, { flag: 'wx' });
await writeFile(validationFileUrl('native-manifest.json', destination), JSON.stringify({ schemaVersion: 1,
  source: '.test-input/evidence/user-views-native-v1/native-run-v4', referenceRoot: path.join(source, 'reference'),
  sourceFiles, projection: { file: 'native-contract.json.gz', sha256: sha256(bytes), bytes: bytes.length },
  coverage: { httpResponses: 108, endpointSnapshots: 108, initialItems: 47, finalItems: 64 },
  seed: 'All 13 initial media tables and four empty/directory-only filesystem domains are reconstructed from complete native before observations. Accounts are created with fresh synthetic passwords and native actor IDs; original authentication rows are excluded.'
}, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ bytes: bytes.length, states: states.length, distinctRows: Object.fromEntries(Object.entries(rows).map(([key, value]) => [key, value.length] as const)) }));
