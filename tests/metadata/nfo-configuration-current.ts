import { fixtureRows, fixtureString, fixtureValue } from '../helpers/required-fixture.ts';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLosslessJson } from '../../src/core/json.js';
import { describeFile } from '../../tools/validation/inventory.ts';
import { verifyNativeBuild } from '../../tools/validation/native-build-inputs.ts';
import { compileOracle } from '../../tools/validation/oracle.ts';
import { assertValidationOutputChild, validationOutputRoot } from '../../tools/validation/paths.ts';
import { configurationJson } from '../core/fixtures/configuration/observations.mts';
import { namedHash, namedError } from '../core/named-configuration-current.ts';
import { nfoConfigurationInput, nfoImageSourcePath } from './fixtures/nfo-configuration-current/input.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
export const nfoInput = nfoConfigurationInput();
const fixture = new URL('./fixtures/nfo-configuration-current/', import.meta.url);
const project = fileURLToPath(new URL('Oracle.csproj', fixture));
let pending;
export const currentNfoConfiguration = () => pending ??= capture();

async function capture() {
  const output = path.join(validationOutputRoot(), 'nfo-configuration-current-' + randomUUID());
  assertValidationOutputChild(output); await mkdir(output);
  const imageBytes = await readFile(nfoImageSourcePath);
  const input = { ...nfoInput, imageSource: { path: nfoImageSourcePath, sha256: namedHash(imageBytes), base64: imageBytes.toString('base64') } };
  const inputBytes = Buffer.from(configurationJson(input)), inputFile = path.join(output, 'input.json');
  await writeFile(inputFile, inputBytes, { flag: 'wx' });
  const profile: typeof import('./fixtures/nfo-configuration-current/profile.json') = JSON.parse(await readFile(new URL('profile.json', fixture), 'utf8'));
  const initialReport = { schemaVersion: 1, identity: input.identity, scope: profile.scope, inputSha256: namedHash(inputBytes),
    inputs: [] as Array<Awaited<ReturnType<typeof describeFile>>>, sourceBindings: [] as Array<{ relative: string; source: unknown }>, captures: [] as Array<{ label: string; record: unknown; observation: Awaited<ReturnType<typeof describeFile>> }>, phaseAcceptance: false, releaseAcceptance: false,
    exclusions: ['whole Native application boot', 'Native EF persistence behind controlled consumer gateways', 'media executors', 'Node unknown-XML preservation is a separate instance-retention contract'] };
  const report: typeof initialReport & {
    build?: { identitySha256: string; runtimeEntriesSha256: unknown; receipt: Awaited<ReturnType<typeof describeFile>> };
    oracleBuild?: unknown;
    failure?: ReturnType<typeof namedError>;
  } = initialReport;
  try {
    for (const name of ['Oracle.csproj', 'Program.cs', 'NfoConsumers.cs', 'input.mts', 'profile.json', 'node-cases.mts']) {
      const description = await describeFile(fileURLToPath(new URL(name, fixture)));
      assert.equal(description.available, true, name); report.inputs.push(description);
    }
    for (const name of [nfoImageSourcePath, 'src/core/resources/configuration-model.json', 'src/core/named-configuration-store.js',
      'src/http/named-configuration-binding.js', 'src/http/configuration-routes.js', 'tests/core/fixtures/named-configuration-current/node-host.mts', 'plugins/nfo/parser.js', 'plugins/nfo/saver.js', 'plugins/nfo/plugin.js',
      'plugins/nfo/user-data-import.js', 'tests/metadata/nfo-configuration-current.ts']) report.inputs.push(await describeFile(path.resolve(name)));
    const build = await verifyNativeBuild();
    report.build = { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256,
      receipt: await describeFile(path.join(build.root, 'receipts/build-receipt.json')) };
    const manifest = JSON.parse(await readFile(path.join(build.root, 'source-offer/jellyfin-source-manifest.json'), 'utf8'));
    for (const relative of profile.sourcePaths) {
      const entry = manifest.files.find((row: { path: string }) => row.path === relative); assert.ok(entry, relative);
      const source = await describeFile(path.join(build.root, 'source', relative));
      assert.equal(source.available, true, relative); assert.equal(source.sha256, entry.sha256, relative);
      report.sourceBindings.push({ relative, source });
    }
    const verify = async (native: ReturnType<typeof parseLosslessJson>, bytes: NonSharedBuffer, record: { outputs: Array<{ filename: string; sha256?: unknown }> }, requestedBytes: Buffer<ArrayBuffer>, consume = false) => {
      assert.equal(fixtureValue(native, "inputSha256"), namedHash(requestedBytes));
      assert.equal(record.outputs.find((row) => path.basename(row.filename) === 'native.json')?.sha256, namedHash(bytes));
      const assemblies = fixtureRows(native, 'assemblies');
      for (const assembly of assemblies) {
        const filename = fixtureString(assembly, 'filename');
        assert.equal((await describeFile(filename)).sha256, assembly.sha256, filename);
      }
      for (const name of consume ? ['Emby.Server.Implementations', 'MediaBrowser.Model'] : ['Emby.Server.Implementations', 'MediaBrowser.Model', 'MediaBrowser.XbmcMetadata']) {
        const assembly = assemblies.find(row => row.name === name); assert.ok(assembly, name);
        assert.equal(assembly.sha256, (await describeFile(path.join(build.runtime, name + '.dll'))).sha256, name);
      }
    };
    const oracle = await compileOracle({ project, output: path.join(output, 'build') });
    report.oracleBuild = oracle.buildRecord;
    const captures = [];
    for (const label of ['initial', 'repeat']) {
      const directory = path.join(output, label), record = await oracle.record({ output: directory, args: [inputFile, '{output}/native.json'] });
      const filename = path.join(directory, 'native.json'), bytes = await readFile(filename), native = parseLosslessJson(bytes.toString());
      await verify(native, bytes, record, inputBytes);
      report.captures.push({ label, record, observation: await describeFile(filename) }); captures.push(native);
    }
    for (const description of report.inputs) assert.equal((await describeFile(description.filename)).sha256, description.sha256, description.filename);
    assert.equal(namedHash(await readFile(inputFile)), namedHash(inputBytes));
    return { input, native: captures[0], repeat: captures[1], output, report, async consume(rows: unknown, label: string) {
      const filename = path.join(output, label + '-input.json'), bytes = Buffer.from(configurationJson(rows)); await writeFile(filename, bytes, { flag: 'wx' });
      const record = await oracle.record({ output: path.join(output, label), args: ['consume', filename, '{output}/native.json'] });
      const resultFile = path.join(output, label, 'native.json'), resultBytes = await readFile(resultFile), native = parseLosslessJson(resultBytes.toString());
      await verify(native, resultBytes, record, bytes, true);
      return { input: await describeFile(filename), record, observation: await describeFile(resultFile), native };
    } };
  } catch (error) { report.failure = namedError(error); throw error; }
  finally { await writeFile(path.join(output, 'capture-report.json'), configurationJson(report), { flag: 'wx' }); }
}
