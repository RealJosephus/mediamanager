import { fixtureObject, fixtureRows, fixtureString, fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeFile } from '../../tools/validation/inventory.ts';
import { verifyNativeBuild } from '../../tools/validation/native-build-inputs.ts';
import { compileOracle } from '../../tools/validation/oracle.ts';
import { assertValidationOutputChild, validationOutputRoot } from '../../tools/validation/paths.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
const profileUrl = new URL('./fixtures/quick-connect-current/current-profile.json', import.meta.url);
export const quickConnectInput: typeof import('./fixtures/quick-connect-current/input.json') = JSON.parse(await readFile(new URL('input.json', profileUrl), 'utf8'));
const sha = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

type ConnectionWindow = { issued?: { Secret: unknown; Code: unknown }; started?: string; finished?: string; dateOffsetMs?: number };

function publicValue(value: unknown, observation: ConnectionWindow) {
  if (value && typeof value === 'object' && !Array.isArray(value) && 'Secret' in value && 'Code' in value && 'DateAdded' in value) {
    assert.match(value.Secret as string, /^[0-9A-F]{64}$/u);
    assert.match(value.Code as string, /^[1-9][0-9]{5}$/u);
    const issued = requireFixture(observation.issued, 'issued quick-connect credentials');
    assert.equal(value.Secret, issued.Secret);
    assert.equal(value.Code, issued.Code);
    const started = Date.parse(fixtureString(observation, 'started')), finished = Date.parse(fixtureString(observation, 'finished')), date = Date.parse(fixtureString(value, 'DateAdded'));
    const offset = observation.dateOffsetMs ?? (date - started > 30_000 ? 60_000 : 0);
    assert.ok(date >= started + offset - 1 && date <= finished + offset + 1,
      `DateAdded ${value.DateAdded} must bind its actual creation, authorization or prepared expiry window`);
    return { ...value, Secret: '<secret>', Code: '<code>', DateAdded: `<window:${offset}>` };
  }
  if (value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'traceId')) {
    assert.ok(fixtureString(value, 'traceId').length > 0);
    return { ...value, traceId: '<trace>' };
  }
  return value;
}

function responseValue(wire: unknown, observation: ConnectionWindow) {
  const response = fixtureObject(wire);
  return { status: response.status, contentType: response.contentType,
    allow: [...new Set(fixtureString(response, 'allow').split(',').map((value) => value.trim()).filter(Boolean))].sort(), hasJson: response.hasJson,
    ...(response.hasJson ? { json: publicValue(response.json, observation) } : { body: response.body }) };
}

export function quickConnectObservation(observation: ConnectionWindow & { callsAfterRead: unknown[]; calls: unknown[]; name: string; response?: unknown; followUp: readonly unknown[] }) {
  assert.deepEqual(observation.callsAfterRead, observation.calls, 'polling and repeated redemption do not authenticate again');
  return { name: observation.name,
    ...(observation.response ? { response: responseValue(observation.response, observation) } : {}),
    followUp: fixtureRows(observation.followUp).map(({ operation, response }) => ({ operation, response: responseValue(response, observation) })),
    calls: observation.calls, callsAfterRead: observation.callsAfterRead };
}

export function directAuthenticationObservation({ name, status, session, deviceCount, oldTokenRetained, loginUnchanged, InvalidLoginAttemptCount }: { name: unknown; status: unknown; session: unknown; deviceCount: unknown; oldTokenRetained: unknown; loginUnchanged: unknown; InvalidLoginAttemptCount: unknown }) {
  return { name, status, session, deviceCount, oldTokenRetained, loginUnchanged, InvalidLoginAttemptCount };
}

let pending;
export const currentQuickConnect = () => pending ??= capture();

async function capture() {
  const profile: typeof import('./fixtures/quick-connect-current/current-profile.json') = JSON.parse(await readFile(profileUrl, 'utf8'));
  const output = path.join(validationOutputRoot(), 'quick-connect-current-' + randomUUID());
  assertValidationOutputChild(output); await mkdir(output);
  const initialReport = { schemaVersion: 1, scope: profile.scope, inputs: [] as Array<{ available: true; kind: "file"; bytes: number; sha256: string; filename: string; role: string; }>, sourceBindings: [] as Array<{ relativePath: string; source: unknown }>, captures: [] as Array<{ iteration: number; record: unknown; observation: Awaited<ReturnType<typeof describeFile>> }>,
    nativeExecutionRecorded: false, independentRepeatAgrees: false, actualNativeInstance: false,
    phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & {
    build?: { identitySha256: string; runtimeEntriesSha256: unknown; receipt: Awaited<ReturnType<typeof describeFile>> };
    consumerInput?: Awaited<ReturnType<typeof describeFile>>;
    error?: { name: unknown; message: unknown; stack: unknown; };
  } = initialReport;
  try {
    for (const expected of profile.inputs) {
      const actual = await describeFile(fileURLToPath(new URL(expected.filename, profileUrl)));
      assert.equal(actual.available, true, expected.filename);
      assert.equal(actual.bytes, expected.bytes, expected.filename);
      assert.equal(actual.sha256, expected.sha256, expected.filename);
      report.inputs.push({ role: expected.role, ...actual });
    }
    for (const [field, count] of Object.entries(profile.cases)) {
      assert.equal(fixtureValue(quickConnectInput, field, "length"), count, field);
      assert.equal(new Set((fixtureValue(quickConnectInput, field) as Array<Record<string, unknown>>).map((value) => typeof value === 'string' ? value : value.name)).size, count, field);
    }
    const build = await verifyNativeBuild();
    report.build = { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256,
      receipt: await describeFile(path.join(build.root, 'receipts/build-receipt.json')) };
    const manifest = JSON.parse(await readFile(path.join(build.root, 'source-offer/jellyfin-source-manifest.json'), 'utf8'));
    for (const relative of profile.sourcePaths) {
      const pinned = manifest.files.find((entry: { path: string }) => entry.path === relative); assert.ok(pinned, relative);
      const source = await describeFile(path.join(build.root, 'source', relative));
      assert.equal(source.sha256, pinned.sha256, relative);
      report.sourceBindings.push({ relativePath: relative, source });
    }
    const inputBytes = await readFile(new URL('input.json', profileUrl)), inputFilename = path.join(output, 'consumer-input.json');
    await writeFile(inputFilename, inputBytes, { flag: 'wx' }); report.consumerInput = await describeFile(inputFilename);
    const project = fileURLToPath(new URL(profile.inputs.find(entry => entry.role === 'oracleProject')!.filename, profileUrl));
    const natives = [];
    const oracle = await compileOracle({ project, output: path.join(output, 'build') });
    for (let iteration = 1; iteration <= 2; iteration++) {
      const directory = path.join(output, 'native-' + iteration);
      const record = await oracle.record({ output: directory, args: [inputFilename, '{output}/native.json'] });
      const filename = path.join(directory, 'native.json'), bytes = await readFile(filename), native = JSON.parse(bytes.toString('utf8'));
      report.captures.push({ iteration, record, observation: await describeFile(filename) });
      assert.equal(record.passed, true); assert.equal(record.build.status, 0); assert.equal(record.process!.status, 0);
      assert.equal(record.outputs.find(entry => entry.filename === filename)?.sha256, sha(bytes));
      assert.equal(native.inputSha256, sha(inputBytes));
      for (const field of ['actualExecution', 'actualManager', 'actualControllers', 'actualBinding', 'actualDefaultAuthorization',
        'sessionManagerControlled', 'principalControlled']) assert.equal(native[field], true, field);
      assert.equal(native.actualNativeInstance, false);
      for (const assembly of native.assemblies) {
        const actual = await describeFile(path.join(build.runtime, assembly.name + '.dll'));
        assert.equal(actual.available, true); assert.equal(actual.sha256, assembly.sha256, assembly.name);
      }
      assert.deepEqual(native.results.map((value: { name: unknown }) => value.name), quickConnectInput.httpCases.map(value => value.name));
      assert.deepEqual(native.expiryResults.map((value: { name: unknown }) => value.name), quickConnectInput.expiryCases.map(value => value.name));
      assert.deepEqual(native.directResults.map((value: { name: unknown }) => value.name), quickConnectInput.directCases);
      natives.push(native);
    }
    const values = (native: { results: unknown[]; expiryResults: unknown[]; directResults: unknown[] }) => ({ http: (native.results as Array<{ callsAfterRead: unknown[]; calls: unknown[]; name: string; response?: { status: unknown; contentType: unknown; allow: string; hasJson: unknown; json: { traceId: { length: number; }; }; body: unknown; }; followUp: unknown[] }>).map(quickConnectObservation), expiry: (native.expiryResults as Array<{ callsAfterRead: unknown[]; calls: unknown[]; name: string; response?: { status: unknown; contentType: unknown; allow: string; hasJson: unknown; json: { traceId: { length: number; }; }; body: unknown; }; followUp: unknown[] }>).map(quickConnectObservation),
      direct: (native.directResults as Array<{ name: unknown; status: unknown; session: unknown; deviceCount: unknown; oldTokenRetained: unknown; loginUnchanged: unknown; InvalidLoginAttemptCount: unknown }>).map(directAuthenticationObservation) });
    const first = values(natives[0]), repeat = values(natives[1]);
    await writeFile(path.join(output, 'native-comparison.json'), json({ first, repeat }), { flag: 'wx' });
    assert.deepEqual(repeat, first, 'independent current Native executions agree on public results and authorization effects');
    report.nativeExecutionRecorded = true; report.independentRepeatAgrees = true;
    const comparisons: unknown[] = [];
    const recordComparison = async (value: unknown) => {
      comparisons.push(value); await writeFile(path.join(output, 'candidate-comparison.json'), json(comparisons));
    };
    return { input: quickConnectInput, native: natives[0], repeat: natives[1], output, report, recordComparison };
  } catch (error) { report.error = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') }; throw error; }
  finally { await writeFile(path.join(output, 'capture-report.json'), json(report), { flag: 'wx' }); }
}
