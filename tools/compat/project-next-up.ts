// Verify frozen NextUp evidence before projecting a self-contained test fixture.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isJsonObject } from '../validation/json-object.ts';

const [sourceArgument, outputArgument] = process.argv.slice(2);
if (!sourceArgument || !outputArgument) throw new Error('Usage: node tools/compat/project-next-up.ts <native-evidence-directory> <new-fixture-file>');
const source = path.resolve(sourceArgument);
const names = ['input.json', 'record-next-up.ts', 'native-http.json', 'stages.json', 'case-stages.json',
  'summary.json', 'reference-stdout.log', 'reference-stderr.log'];
const bytes = Object.fromEntries(await Promise.all(names.map(async name => [name, await readFile(path.join(source, name))])));
function parse(name: string): unknown { return JSON.parse(bytes[name].toString('utf8')); }
function object(name: string) {
  const value = parse(name);
  assert.ok(isJsonObject(value), name + ' must contain an object');
  return value;
}
function records(value: unknown, name: string) {
  assert.ok(Array.isArray(value) && value.every(isJsonObject), name + ' must contain records');
  return value;
}
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(value));
const input = object('input.json'), http = object('native-http.json'), stages = object('stages.json');
const caseStages = records(parse('case-stages.json'), 'case-stages.json'), summary = object('summary.json');
const cases = records(input.cases, 'input cases');
const responses = records(http.records, 'HTTP records').map(record => {
  assert.ok(isJsonObject(record.response) && typeof record.response.status === 'number', 'a response must have a numeric status');
  return { name: record.name, endpoint: record.endpoint, status: record.response.status };
});
assert.ok(isJsonObject(stages.before) && isJsonObject(stages.before.database) && Array.isArray(stages.before.database.baseItems));
assert.equal(summary.passed, true);
assert.equal(summary.candidateVerified, false);
assert.equal(summary.phaseAcceptance, false);
assert.equal(summary.fixtureSha256, hash(bytes['input.json']));
assert.equal(summary.recorderSha256, hash(bytes['record-next-up.ts']));
assert.deepEqual(summary.processResult, { code: 0, signal: null });
assert.equal(summary.portAvailable, true);
assert.equal(summary.cases, responses.length);
assert.equal(summary.snapshots, caseStages.length);
assert.equal(summary.cases, cases.reduce((count, item) => {
  assert.ok(item.endpoints == null || Array.isArray(item.endpoints));
  return count + (item.endpoints?.length ?? 2);
}, 0));
assert.deepEqual(stages.before, stages.afterReads);
assert.deepEqual(stages.afterReads, stages.afterShutdown);
for (const [index, stage] of caseStages.entries()) {
  assert.deepEqual([stage.name, stage.endpoint], [responses[index].name, responses[index].endpoint]);
  assert.deepEqual(stage.before, stage.after);
  assert.deepEqual(stage.before, stages.before);
  const scenario = cases.find(item => item.name === stage.name);
  assert.ok(scenario, 'unrecognized case ' + String(stage.name));
  assert.equal(responses[index].status, scenario.expectedStatus ?? 200);
}
const log = bytes['reference-stdout.log'].toString('utf8');
const errors = [...log.matchAll(/ArgumentNullException: Value cannot be null\. \(Parameter 'filter\.User'\)/gu)];
assert.equal(errors.length, responses.filter(record => record.status === 400).length);
assert.equal(bytes['reference-stderr.log'].length, 0);
await writeFile(path.resolve(outputArgument), JSON.stringify({ schemaVersion: 1,
  source: { directory: path.relative(process.cwd(), source).replaceAll('\\', '/'),
    files: Object.fromEntries(names.map(name => [name, { bytes: bytes[name].length, sha256: hash(bytes[name]) }])),
    projection: 'Complete original HTTP records and initial native BaseItems; full endpoint and shutdown snapshots are verified without normalization and bound by SHA256.' },
  summary, http, initialBaseItems: stages.before.database.baseItems,
  immutableState: { readStages: ['before', 'afterReads', 'afterShutdown'].map(name => ({ name, sha256: digest(stages[name]) })),
    caseStages: caseStages.map(stage => ({ name: stage.name, endpoint: stage.endpoint,
      beforeSha256: digest(stage.before), afterSha256: digest(stage.after) })) },
  nativeErrors: { type: 'ArgumentNullException', parameter: 'filter.User', count: errors.length },
}, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ source: path.relative(process.cwd(), source), output: outputArgument,
  responses: summary.cases, snapshots: summary.snapshots, passed: true, phaseAcceptance: false }));
