import { fixtureField } from '../helpers/required-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLosslessJson } from '../../src/core/json.js';
import { describeFile } from '../../tools/validation/inventory.ts';
import { verifyNativeBuild } from '../../tools/validation/native-build-inputs.ts';
import { compileOracle } from '../../tools/validation/oracle.ts';
import { assertValidationOutputChild, validationOutputRoot } from '../../tools/validation/paths.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
const fixture = new URL('./fixtures/configuration/', import.meta.url);
const inputFile = new URL('current/input.json', fixture);
const inputBytes = await readFile(inputFile);
export const input: typeof import('./fixtures/configuration/current/input.json') = JSON.parse(inputBytes.toString('utf8'));
export const configurationProject = fileURLToPath(new URL('current/Oracle.csproj', fixture));
const sha = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');

let pending;
export const currentConfiguration = () => pending ??= capture();

async function capture() {
  const profile: typeof import('./fixtures/configuration/current-profile.json') = JSON.parse(await readFile(new URL('current-profile.json', fixture), 'utf8'));
  const output = path.join(validationOutputRoot(), 'configuration-current-' + randomUUID());
  assertValidationOutputChild(output); await mkdir(output);
  const initialReport = { schemaVersion: 1, scope: profile.scope, inputs: [] as Array<{ available: true; kind: "file"; bytes: number; sha256: string; filename: string; role: string; }>, sourceBindings: [] as Array<{ relativePath: string; source: unknown }>, captures: [] as Array<{ label: string; record: Awaited<ReturnType<Awaited<ReturnType<typeof compileOracle>>['record']>>; observation: Awaited<ReturnType<typeof describeFile>> }>,
    nativeExecutionRecorded: false, phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & {
    build?: { identitySha256: string; runtimeEntriesSha256: unknown; receipt: Awaited<ReturnType<typeof describeFile>> };
    error?: { name: unknown; message: unknown; stack: unknown; };
  } = initialReport;
  try {
    for (const expected of profile.inputs) {
      const actual = await describeFile(fileURLToPath(new URL(expected.filename, fixture)));
      assert.equal(actual.available, true, expected.filename);
      assert.equal(actual.bytes, expected.bytes, expected.filename);
      assert.equal(actual.sha256, expected.sha256, expected.filename);
      report.inputs.push({ role: expected.role, ...actual });
    }
    const build = await verifyNativeBuild();
    report.build = { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256,
      receipt: await describeFile(path.join(build.root, 'receipts/build-receipt.json')) };
    const manifest = JSON.parse(await readFile(path.join(build.root, 'source-offer/jellyfin-source-manifest.json'), 'utf8'));
    for (const relative of profile.sourcePaths) {
      const expected = manifest.files.find((entry: { path: string }) => entry.path === relative); assert.ok(expected, relative);
      const source = await describeFile(path.join(build.root, 'source', relative));
      assert.equal(source.sha256, expected.sha256, relative);
      report.sourceBindings.push({ relativePath: relative, source });
    }
    const observations: Array<{ [key: string]: unknown; inputSha256: string; results: Array<{ name: unknown; }>; assemblies: Array<{ name: string; }>; }> = [] as { [key: string]: unknown; inputSha256: string; results: Array<{ name: unknown; }>; assemblies: Array<{ name: string; }>; }[];
    const oracle = await compileOracle({ project: configurationProject, output: path.join(output, 'build') });
    for (const label of ['initial', 'repeat']) {
      const directory = path.join(output, label);
      const record = await oracle.record({ output: directory,
        args: [fileURLToPath(inputFile), '{output}/native.json'] });
      const filename = path.join(directory, 'native.json'), bytes = await readFile(filename);
      const native = parseLosslessJson(bytes.toString('utf8')) as { inputSha256: string; results: Array<{ name: unknown; }>; assemblies: Array<{ name: string; }>; [key: string]: unknown };
      report.captures.push({ label, record, observation: await describeFile(filename) });
      assert.equal(record.passed, true); assert.equal(record.build.status, 0); assert.equal(record.process!.status, 0);
      assert.equal(record.outputs.find(entry => entry.filename === filename)?.sha256, sha(bytes));
      assert.equal(native!.inputSha256, sha(inputBytes));
      for (const flag of ['actualXmlSerializer', 'actualConfigurationHelper', 'actualPluginConfiguration', 'actualFiles']) {
        assert.equal(native![flag], true, flag);
      }
      assert.deepEqual(native!.results.map((row) => row.name), input.map(row => row.name));
      for (const assembly of native!.assemblies) {
        const actual = await describeFile((fixtureValue(assembly, "filename") as string));
        assert.equal(actual.available, true); assert.equal(actual.sha256, fixtureField(assembly, "sha256"), (fixtureField(assembly, "filename") as undefined | string | Error));
      }
      for (const name of ['Emby.Server.Implementations', 'MediaBrowser.Model', 'MediaBrowser.Providers']) {
        const assembly = native!.assemblies.find((entry) => entry.name === name); assert.ok(assembly, name);
        assert.equal(fixtureValue(assembly, "sha256"), (await describeFile(path.join(build.runtime, name + '.dll'))).sha256, name);
      }
      observations.push(native);
    }
    report.nativeExecutionRecorded = true;
    return { native: observations[0], repeat: observations[1], record: report.captures[0].record, output, report };
  } catch (error) { report.error = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') }; throw error; }
  finally { await writeFile(path.join(output, 'capture-report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' }); }
}
