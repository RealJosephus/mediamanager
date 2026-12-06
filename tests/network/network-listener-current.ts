import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLosslessJson } from '../../src/core/json.js';
import { describeFile } from '../../tools/validation/inventory.ts';
import { verifyNativeBuild } from '../../tools/validation/native-build-inputs.ts';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { assertValidationOutputChild, validationOutputRoot } from '../../tools/validation/paths.ts';
import { configurationJson } from '../core/fixtures/configuration/observations.mts';
import { namedError, namedHash } from '../core/named-configuration-current.ts';
import { networkListenerInput } from './fixtures/network-listener-current/input.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
export const listenerInput = networkListenerInput();
const fixture = new URL('./fixtures/network-listener-current/', import.meta.url);
const project = fileURLToPath(new URL('Oracle.csproj', fixture));
interface SealedFile { filename: string; size: number; sha256: string }
interface CertificateMaterial { file: SealedFile; certificate: SealedFile; derSha256: string }
export type CertificateName = 'a' | 'b' | 'certificateOnly';
interface PreparedCertificates extends Record<CertificateName, CertificateMaterial> {
  inputSha256: string; originalPem: { certificate: SealedFile; key: SealedFile }; bad: SealedFile; missing: string; password: string;
}
interface AssemblySeal { name: string; filename: string; sha256: string }
interface Envelope<Result> { result: Result; assemblies: AssemblySeal[] }
interface Peer { derBase64: string | null; sha256: string | null; trusted: boolean; policy: string }
interface SystemInfo { HasPendingRestart?: boolean; WebSocketPortNumber?: number; LocalAddress?: string }
export interface ListenerResponse {
  url: string; status: number | null; text: string; headers: Record<string, string[]> | null; peers: Peer[];
  contentType: string | null; json: SystemInfo | null; error: unknown;
}
interface Probe {
  label: string; address: string; ping: ListenerResponse; forwardedHttps: ListenerResponse; info: ListenerResponse;
  currentUrl: string; ListenWithHttps: boolean; HasPendingRestart: boolean;
}
interface NetworkConfiguration extends Record<string, unknown> {
  InternalHttpPort: number; InternalHttpsPort: number; CertificatePath?: string | null;
}
interface DiskSnapshot<Value> { filename: string; value: Value | null; directory: boolean; bytes: string | null; error: unknown }
interface CapturedState {
  captured: { HttpPort: number; HttpsPort: number }; ListenWithHttps: boolean; HasPendingRestart: boolean;
  configuration: NetworkConfiguration; system: { IsPortAuthorized: boolean }; localUrl: { value: string | null; error: unknown };
  networkDisk: DiskSnapshot<NetworkConfiguration>; systemDisk: DiskSnapshot<{ IsPortAuthorized: boolean }>; metadataDisk: DiskSnapshot<unknown>;
}
interface ListenerStep { index: number; response: ListenerResponse | null; error: unknown; barrierError: unknown; state: CapturedState }
export interface ListenerCase {
  name: string; root: string; accepted: boolean; error: unknown; addresses: string[];
  tokens: { $http: number; $https: number; $nextHttp: number; [token: string]: string | number };
  afterInit: CapturedState | null; steps: ListenerStep[]; probes: Probe[]; unboundProbes: { index: number; response: ListenerResponse }[];
  close: { errors: unknown[]; ports: { address: string; connectedAfterClose: boolean; connectError: unknown; reboundAfterClose: boolean; rebindError: unknown }[] };
  operationFailures: { owner: { index?: number }; error: unknown }[];
  events: { phase: string; accepted: boolean; error: unknown; observationError: unknown; state: CapturedState }[];
  finalFiles: { network: DiskSnapshot<NetworkConfiguration>; system: DiskSnapshot<{ IsPortAuthorized: boolean }>; originalSystem: DiskSnapshot<{ IsPortAuthorized: boolean }> | null };
}
interface ListenerCapture { inputSha256: string; preparedSha256: string; cases: ListenerCase[]; preparedFiles: SealedFile[] }

let pending: ReturnType<typeof capture> | undefined;
export const currentNetworkListeners = ({ signal }: { signal?: AbortSignal } = {}) => pending ??= capture(signal!);

async function capture(signal: AbortSignal) {
  const output = path.join(validationOutputRoot(), 'network-listener-current-' + randomUUID());
  assertValidationOutputChild(output); await mkdir(output);
  const input = listenerInput, bytes = Buffer.from(configurationJson(input)), inputFile = path.join(output, 'input.json');
  await writeFile(inputFile, bytes, { flag: 'wx' });
  const profile: typeof import('./fixtures/network-listener-current/profile.json') = JSON.parse(await readFile(new URL('profile.json', fixture), 'utf8'));
  const initialReport = { schemaVersion: 1, identity: input.identity, scope: profile.scope, partialLimitations: profile.partialLimitations,
    input: await describeFile(inputFile), inputSha256: namedHash(bytes), inputs: [] as Array<Awaited<ReturnType<typeof describeFile>>>, sourceBindings: [] as Array<{ relative: string; source: unknown }>, captures: [] as Array<{ label: string; record: unknown; observation: Awaited<ReturnType<typeof describeFile>> }>,
    phaseAcceptance: false, releaseAcceptance: false, nodeProductionConformance: false };
  const report: typeof initialReport & {
    build?: { identitySha256: string; runtimeEntriesSha256: unknown; receipt: Awaited<ReturnType<typeof describeFile>> };
    prepare?: { record: unknown; observation: Awaited<ReturnType<typeof describeFile>>; material: SealedFile[] };
    failure?: ReturnType<typeof namedError>;
  } = initialReport;
  try {
    for (const name of ['Oracle.csproj', 'Program.cs', 'HostCases.cs', 'Certificates.cs', 'input.mts', 'profile.json']) report.inputs.push(await describeFile(fileURLToPath(new URL(name, fixture))));
    for (const name of ['tests/network/network-listener-current.ts', 'tests/network/network-listener-native.test.ts',
      'tests/playback/fixtures/localhost-tls.crt', 'tests/playback/fixtures/localhost-tls.key']) report.inputs.push(await describeFile(path.resolve(name)));
    for (const source of report.inputs) assert.equal(source.available, true, source.filename);
    // Seal declared input/source identities before any producer creates new certs.
    await writeFile(path.join(output, 'input-source-seal.json'), configurationJson(report), { flag: 'wx' });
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
    await writeFile(path.join(output, 'native-source-seal.json'), configurationJson({ build: report.build, sourceBindings: report.sourceBindings }), { flag: 'wx' });
    const verify = async (payload: Envelope<{ inputSha256: string }>, raw: Buffer, record: { outputs: Array<{ filename: string; sha256?: unknown }> }, filename: string, prepare: boolean) => {
      assert.equal(payload.result.inputSha256, namedHash(bytes));
      assert.equal(record.outputs.find((row) => row.filename === filename)?.sha256, namedHash(raw));
      for (const assembly of payload!.assemblies) assert.equal((await describeFile(assembly.filename)).sha256, assembly.sha256, assembly.filename);
      if (!prepare) for (const name of ['Emby.Server.Implementations', 'MediaBrowser.Model', 'MediaBrowser.Common', 'Jellyfin.Networking', 'Jellyfin.Api', 'jellyfin']) {
        const assembly = payload.assemblies.find((row) => row.name === name); assert.ok(assembly, name);
        assert.equal(assembly.sha256, (await describeFile(path.join(build.runtime, name + '.dll'))).sha256, name);
      }
    };
    const directory = path.join(output, 'prepare');
    signal?.throwIfAborted();
    const record = await recordOracle({ project, output: directory, args: ['prepare', inputFile, '{output}/prepared.json',
      path.resolve('tests/playback/fixtures/localhost-tls.crt'), path.resolve('tests/playback/fixtures/localhost-tls.key')] });
    const preparedFile = path.join(directory, 'prepared.json'), preparedRaw = await readFile(preparedFile), payload = parseLosslessJson(preparedRaw.toString()) as unknown as Envelope<PreparedCertificates>;
    await verify(payload, preparedRaw, record, preparedFile, true);
    const preparedCertificates = payload.result;
    const material = [preparedCertificates.originalPem.certificate, preparedCertificates.originalPem.key, preparedCertificates.bad,
      ...(['a', 'b', 'certificateOnly'] as const).flatMap(name => [preparedCertificates[name].file, preparedCertificates[name].certificate])];
    for (const file of material) {
      const actual = await describeFile(file.filename); assert.equal(actual.available, true); assert.equal(actual.sha256, file.sha256, file.filename); assert.equal(actual.bytes, file.size, file.filename);
    }
    report.prepare = { record, observation: await describeFile(preparedFile), material };
    await writeFile(path.join(output, 'prepared-material-seal.json'), configurationJson(report.prepare), { flag: 'wx' });
    const captures: ListenerCapture[] = [];
    for (const label of ['initial', 'repeat']) {
      signal?.throwIfAborted();
      const directory = path.join(output, label), record = await recordOracle({ project, output: directory, args: [inputFile, preparedFile, '{output}/native.json'] });
      const filename = path.join(directory, 'native.json'), raw = await readFile(filename), payload = parseLosslessJson(raw.toString()) as unknown as Envelope<ListenerCapture>;
      await verify(payload, raw, record, filename, false);
      assert.equal(payload!.result.preparedSha256, namedHash(preparedRaw));
      assert.deepEqual(payload!.result.cases.map((row) => row.name), [...input.listeners, ...input.effects].map(row => row.name));
      for (const file of payload!.result.preparedFiles) assert.equal((await describeFile(file.filename)).sha256, file.sha256, file.filename);
      captures.push(payload!.result); report.captures.push({ label, record, observation: await describeFile(filename) });
    }
    for (const file of material) assert.equal((await describeFile(file.filename)).sha256, file.sha256, file.filename);
    for (const source of report.inputs) assert.equal((await describeFile(source.filename)).sha256, source.sha256, source.filename);
    assert.equal(namedHash(await readFile(inputFile)), namedHash(bytes));
    assert.equal(namedHash(await readFile(preparedFile)), namedHash(preparedRaw));
    return { input, preparedCertificates, native: captures[0], repeat: captures[1], report, output };
  } catch (error) { report.failure = namedError(error); throw error; }
  finally { await writeFile(path.join(output, 'capture-report.json'), configurationJson(report), { flag: 'wx' }); }
}
