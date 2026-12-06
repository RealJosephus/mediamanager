import { fixtureField } from '../../../helpers/required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import { observationVariants } from '../../../helpers/observation-variants.ts';
import { testDouble } from '../../../helpers/test-double.ts';
import type { IncomingMessage } from 'node:http';
import { listeningPort } from '../../../helpers/listening-port.ts';
import path from 'node:path';
import { request } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, utimes } from 'node:fs/promises';
import { FallbackFonts } from '../../../../src/playback/fallback-fonts.js';
import { defaultConfiguration } from '../../../../src/core/configuration-xml.js';
import { AuthenticationService } from '../../../../src/users/authentication-service.js';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../../../src/storage/index.js';
import { StorageFileSystem } from '../../../../src/storage/files.js';
import { LocalAdapter } from '../../../../plugins/local/adapter.js';
import { createTestApplication } from '../../../helpers/application.ts';
import { fallbackFontFailureFiles } from './input.mts';

const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
export const sourceError = (error: unknown): unknown => {
  const errorFields = error as Record<string, unknown> & { errors: readonly unknown[] };
  return error === undefined ? undefined : error === null || typeof error !== 'object' ? error : Array.isArray(error) ? error.map(sourceError) : {
  ...Object.fromEntries(Object.getOwnPropertyNames(error).map(key => [key,
    key === 'cause' ? sourceError(errorFields[key]) : key === 'errors' ? Array.from(errorFields[key], sourceError) : errorFields[key]] as const)),
};
};
type FontResponse = import('node:http').ServerResponse;
const responseValue = (response: FontResponse) => ({ hasStarted: response.headersSent, status: response.statusCode, headers: { ...response.getHeaders() } });

interface FontFaultStep { path: string; executionFault?: string }
interface FontFaultCapture {
  phase?: string;
  filename: string;
  bytes: number;
  sha256: string;
  before: ReturnType<typeof responseValue>;
  after?: ReturnType<typeof responseValue>;
  restored: boolean;
  cleanupFailed: boolean;
  cleanup: unknown;
  cleanupType?: string;
  failed?: boolean;
  failureType?: string;
  failure?: unknown;
}
export interface ArmedFontFault {
  step: FontFaultStep;
  filename: string;
  request?: unknown;
  response?: FontResponse;
  finalResponse?: ReturnType<typeof responseValue>;
  executionFault?: FontFaultCapture;
  sourceFailed?: boolean;
  sourceFailure?: unknown;
}

export async function seedFaultFiles(directory: string) {
  for (const input of fallbackFontFailureFiles) {
    const filename = path.join(directory, input.path); await mkdir(path.dirname(filename), { recursive: true });
    const handle = await open(filename, 'wx');
    try { if (input.length === undefined) await handle.writeFile(Buffer.from(input.bytes, 'base64')); else await handle.truncate(input.length); }
    finally { await handle.close(); }
    await utimes(filename, new Date('2024-06-02T12:34:56Z'), new Date('2024-06-02T12:34:56Z'));
  }
}

/** Move only this capture's owned source; delegate every failure to real storage. */
export async function openMissingFontHost({ directory, assets = new Map() }: { directory: string; assets?: ReadonlyMap<string, { type: string; bytes: Uint8Array }> }) {
  const registry = new StorageRegistry(); registry.registerType('font-fault', configuration => LocalAdapter.open(configuration));
  await registry.createInstance('fonts', 'font-fault', { root: directory, writable: false });
  const vfs = new VirtualFileSystem(registry); vfs.mount({ path: '/fonts', instanceId: 'fonts', capabilities: {} });
  const identityMap = new IdentityAccessMap(); identityMap.addPrefix({ identityRoot: directory, accessRoot: '/fonts',
    style: process.platform === 'win32' ? 'windows' : 'posix', caseSensitive: process.platform !== 'win32',
    returnAccess: 'Owned same-run missing-font capture files.' });
  const fileSystem = new StorageFileSystem({ vfs, identityMap }), diagnostics: Array<{ request?: string; phase: string; error: unknown }> = [], faults: FontFaultCapture[] = [];
  const fonts = new FallbackFonts({ fileSystem, getEncodingOptions: () => ({ FallbackFontPath: path.join(directory, 'fonts-A'), EnableFallbackFont: true }) });
  let armed: ArmedFontFault | undefined, executing: ArmedFontFault | undefined;
  let application: Awaited<ReturnType<typeof createTestApplication>>;
  const missingFile = async <Result,>(state: ArmedFontFault, response: FontResponse, operation: () => Result): Promise<Awaited<Result>> => {
    const filename = state.filename, bytes = await readFile(filename), backup = filename + '.' + randomUUID() + '.held';
    const fault: FontFaultCapture = state.executionFault = { phase: state.step.executionFault, filename, bytes: bytes.length, sha256: hash(bytes),
      before: responseValue(response), restored: false, cleanupFailed: false, cleanup: null };
    faults.push(fault); await rename(filename, backup);
    let failed = false, primary;
    try { return await operation(); }
    catch (error) { failed = true; primary = error; state.sourceFailed = true; state.sourceFailure = error; throw error; }
    finally {
      fault.after = responseValue(response);
      fault.failed = failed; fault.failureType = typeof primary; fault.failure = sourceError(primary);
      try { await rename(backup, filename); fault.restored = (await readFile(filename)).equals(bytes); }
      catch (error) {
        fault.cleanupFailed = true; fault.cleanupType = typeof error; fault.cleanup = sourceError(error);
        throw failed ? new AggregateError([primary, error], 'Owned font restoration failed.', { cause: primary }) : error;
      }
    }
  };
  const originalFile = fonts.file.bind(fonts), originalRead = fileSystem.openRead.bind(fileSystem);
  fonts.file = async (...args) => {
    const result = observationVariants(await originalFile(...args)), state = armed;
    if (!state || typeof result.send !== 'function') return result;
    armed = undefined;
    const send = result.send.bind(result);
    result.send = async (incoming: import('../../../../src/http/binary-result.js').BinaryRequest, response) => {
      state.request = 'url' in incoming ? incoming.url : undefined; state.response = response; executing = state;
      response.once('finish', () => { state.finalResponse = responseValue(response); });
      try {
        if (state.step.executionFault === 'delete-before-execution') return await missingFile(state, response, () => send(incoming, response));
        return await send(incoming, response);
      } finally { state.finalResponse = responseValue(response); executing = undefined; }
    };
    return result;
  };
  fileSystem.openRead = async (...args) => {
    const state = executing;
    if (state?.step.executionFault !== 'delete-before-sendfile') return originalRead(...args);
    return missingFile(state, state.response!, () => originalRead(...args));
  };
  const authentication = new AuthenticationService({ store: testDouble<import('../../../../src/database/query-contracts.js').PostgresStore<import('../../../../src/users/device-contracts.js').DeviceDatabase>>({}), users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof AuthenticationService>[0]>["users"]>>({}), serverId: 'font-fault', isLocalNetwork: () => true });
  authentication.authenticate = async () => testDouble<Awaited<ReturnType<typeof authentication.authenticate>>>({ IsAuthenticated: true, IsApiKey: true, IsAdministrator: true,
    UserId: 'f81b0000000000000000000000000001', User: testDouble<NonNullable<import('../../../../src/users/authentication-service.js').AuthenticatedUser>>({ Policy: { EnableRemoteAccess: true }, AccessSchedules: [] }) });
  try {
    application = await createTestApplication({ configuration: { ...defaultConfiguration('server'), IsStartupWizardCompleted: true },
      authentication, fallbackFonts: fonts, onError: (error, context) => diagnostics.push({ request: context!.request.url, phase: context!.phase, error }) });
    application.server.removeListener('request', application.handler);
    application.server.on('request', (incoming, response) => {
      const asset = assets.get(new URL(incoming.url!, 'http://font-fault.invalid').pathname);
      if (asset) { response.writeHead(200, { 'Content-Type': asset.type, 'Content-Length': asset.bytes.length }); response.end(asset.bytes); return; }
      void application.handler(incoming, response);
    });
    await new Promise<void>((resolve, reject) => { application.server.once('error', reject); application.server.listen(0, '127.0.0.1', resolve); });
  } catch (error) {
    try { await registry.close(); }
    catch (cleanup) { throw Object.assign(new AggregateError([error, cleanup], 'Missing-font host preparation and cleanup failed.', { cause: error }),
      Object.fromEntries(['code', 'status', 'statusCode'].filter(key => fixtureField(error, key) !== undefined).map(key => [key, (error as Record<string, unknown>)[key]] as const))); }
    throw error;
  }
  const origin = 'http://127.0.0.1:' + listeningPort(application.server);
  return { origin, diagnostics, faults, fileSystem,
    arm(step: FontFaultStep): ArmedFontFault {
      if (armed || executing) throw new Error('The previous owned font fault is still active.');
      const filename = path.join(directory, 'fonts-A', decodeURIComponent(new URL(step.path, origin).pathname.split('/').at(-1)!));
      return armed = { step, filename };
    },
    async drain() { await application.drainRequests(); },
    async close() {
      const errors = [];
      for (const operation of [() => fonts.close(), async () => {
        application.beginClose(); await application.drainRequests();
        if (application.server.listening) await new Promise<void>((resolve, reject) => application.server.close(error => error ? reject(error) : resolve()));
      }, () => registry.close()]) try { await operation(); } catch (error) { errors.push(error); }
      if (errors.length) throw new AggregateError(errors, 'Missing-font capture cleanup failed.', { cause: errors[0] });
    },
  };
}

/** Keep all received bytes, including an interrupted response, without replay. */
export async function captureFontResponse(origin: string, step: { name: string; path: string; method: string; headers?: import('node:http').OutgoingHttpHeaders }, signal: AbortSignal) {
  return new Promise<{ name: string; status: number | null; headers: import('node:http').IncomingHttpHeaders; bodyBase64: string; bodyComplete: boolean; clientFailure: unknown }>(resolve => {
    const chunks: Uint8Array<ArrayBufferLike>[] = []; let response: IncomingMessage, finished = false;
    const finish = (bodyComplete: boolean, error?: Error) => {
      if (finished) return; finished = true;
      resolve({ name: step.name, status: response?.statusCode ?? null, headers: response?.headers ?? {},
        bodyBase64: Buffer.concat(chunks).toString('base64'), bodyComplete, clientFailure: sourceError(error) ?? null });
    };
    const client = request(origin + step.path, { method: step.method, headers: step.headers,
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)].filter(Boolean)) }, incoming => {
      response = incoming;
      incoming.on('data', bytes => chunks.push(bytes));
      incoming.once('end', () => finish(true)); incoming.once('error', error => finish(false, error));
      incoming.once('close', () => { if (!incoming.complete) finish(false); });
    });
    client.once('error', error => finish(false, error)); client.end();
  });
}
