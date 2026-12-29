import { isCliEntry } from '../cli-entry.ts';
import { spawn, spawnSync, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { dependencyClosure, dependencyVariables, describeFile, inventory, sha256 } from './inventory.ts';
import { captureInputIdentity, inputsUnchanged } from './inputs.ts';
import { dvdReferenceInputs } from './dvd-reference-inputs.ts';
import { blurayReferenceInputs } from './bluray-reference-inputs.ts';
import { assertIsolatedOutput, repositoryRoot, validationExecutable, validationOutputRoot } from './paths.ts';
import registrationReporter, { progressLineLimit, progressPrefix, progressRecord } from './tap-registration-reporter.ts';
import { launchSelectedTests } from './test-launcher.ts';
import { isTestFile } from './test-selection.ts';
import { fullPartition, fullShardCount } from './full-partitions.ts';
import { withRuntimePaths } from '../runtime-paths.ts';

type Inventory = Awaited<ReturnType<typeof inventory>>;
type CandidateEntry = { path: string; available: boolean; sha256?: string; bytes?: number };
type Conditions = { candidateUnchanged: boolean; currentInputUnchanged: boolean; currentReleaseInputReady: boolean;
  scopeComplete?: boolean; registrationComplete?: boolean; testResourcesReleased?: boolean };
type CountName = 'tests' | 'suites' | 'pass' | 'fail' | 'cancelled' | 'skipped' | 'todo';
type TapCounts = Record<CountName, number | null>;
interface ServiceProbe {
  name: string; variable: string; configured: boolean; available: boolean; version?: string;
  identity?: { address?: string; system_identifier?: string }; mediaRoot?: string; sourceSha256?: string;
  completeOriginalDvd?: boolean; completeOriginalBluray?: boolean; errorCode?: string; error?: string;
}
function errorCode(error: unknown) {
  if (typeof error === 'object' && error && 'code' in error && typeof error.code === 'string') return error.code;
  return error instanceof Error ? error.name : undefined;
}
function errorMessage(error: unknown) { return error instanceof Error ? error.message : String(error); }

void registrationReporter;
void launchSelectedTests;
const testLauncher = fileURLToPath(new URL('./test-launcher.ts', import.meta.url));

export async function validationPhase<T>(label: string, operation: () => T | Promise<T>, { environment = process.env, write = text => process.stderr.write(text) }: {
  environment?: NodeJS.ProcessEnv; write?: (value: string) => unknown;
} = {}) {
  if (environment.GITHUB_ACTIONS !== 'true') return operation();
  const started = Date.now();
  const report = (state: string) => write(`[strict ${new Date().toISOString()}] ${label}: ${state} (${Math.round((Date.now() - started) / 1000)}s).\n`);
  report('started');
  const heartbeat = setInterval(() => report('still running'), 60000);
  heartbeat.unref();
  try { const result = await operation(); report('completed'); return result; }
  catch (error) { report('failed'); throw error; }
  finally { clearInterval(heartbeat); }
}

export function progressForwarder({ environment = process.env, selected, write = text => process.stderr.write(text) }: {
  environment?: NodeJS.ProcessEnv; selected: readonly string[]; write?: (value: string) => unknown;
}): (chunk: Buffer) => void {
  if (environment.GITHUB_ACTIONS !== 'true') return () => {};
  const selectedSet = new Set(selected), annotated = new Set(), decoder = new StringDecoder('utf8');
  const report = (text: string) => { try { write(text); } catch { /* CI diagnostics cannot change the native result. */ } };
  const annotationPath = (filename: string) => filename.length > 0 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\\]/u.test(filename)
    && !path.posix.isAbsolute(filename) && !path.win32.parse(filename).root
    && filename.split('/').every(part => part !== '' && part !== '.' && part !== '..');
  const escapeProperty = (value: string) => value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
    .replaceAll(':', '%3A').replaceAll(',', '%2C');
  let pending = '', dropping = false;
  return chunk => {
    const text = decoder.write(chunk);
    let offset = 0;
    while (offset < text.length) {
      const newline = text.indexOf('\n', offset), end = newline === -1 ? text.length : newline;
      if (!dropping) {
        if (pending.length + end - offset > progressLineLimit) { pending = ''; dropping = true; }
        else pending += text.slice(offset, end);
      }
      if (newline === -1) break;
      if (!dropping && pending.startsWith(progressPrefix)) {
        let value;
        try { value = JSON.parse(pending.slice(progressPrefix.length)); } catch { /* Keep malformed output only in stderr.txt. */ }
        const record = progressRecord(value, selectedSet);
        if (record) {
          // Ordinary test progress is already preserved in stderr.txt. Keep
          // the live console usable through all selected files in a full run.
          if (record.kind === 'file' || !['start', 'passed'].includes(record.event)) {
            report(progressPrefix + JSON.stringify(record) + '\n');
          }
          // A reporter's failed progress alone is insufficient: require the
          // immediate observer's explicit native completion confirmation.
          if (value.passed === false && record.kind === 'file' && record.event === 'failed'
            && record.line === 1 && record.column === 1 && annotationPath(record.file) && !annotated.has(record.file)) {
            annotated.add(record.file);
            report(`::error file=${escapeProperty(record.file)}::Selected test file failed (selected-file-failed).\n`);
          }
        }
      }
      pending = ''; dropping = false; offset = newline + 1;
    }
  };
}

export const baseTests = Object.freeze([
  'tests/core/authorization.test.ts', 'tests/core/password.test.ts', 'tests/core/composite-format.test.ts',
  'tests/storage/vfs.test.ts', 'tests/storage/alist.test.ts', 'tests/storage/webdav.test.ts', 'tests/database/sqlite.test.ts',
  'tests/compat/differential.test.ts',
]);

export function parseTapSummary(output: string) {
  const counts: TapCounts = { tests: null, suites: null, pass: null, fail: null, cancelled: null, skipped: null, todo: null };
  for (const key of Object.keys(counts) as CountName[]) {
    const matches = [...output.matchAll(new RegExp(`^# ${key} (\\d+)$`, 'gmu'))];
    counts[key] = matches.length === 1 ? Number(matches[0][1]) : null;
  }
  return counts;
}

export function successfulRun(exitCode: number | null, counts: TapCounts) {
  return exitCode === 0 && typeof counts.tests === 'number' && Number.isInteger(counts.tests) && counts.tests > 0 && counts.pass === counts.tests
    && (['fail', 'cancelled', 'skipped', 'todo'] as const).every(key => counts[key] === 0);
}

export function resultOutcome(exitCode: number | null, counts: TapCounts, {
  candidateUnchanged, currentInputUnchanged, currentReleaseInputReady, scopeComplete = true, registrationComplete = true,
  testResourcesReleased = true,
}: Conditions) {
  if (!candidateUnchanged || !currentInputUnchanged || !currentReleaseInputReady || !scopeComplete || !registrationComplete
    || !testResourcesReleased) return 'incomplete';
  return successfulRun(exitCode, counts) ? 'passed' : 'failed';
}

export async function auditTestResourceLeases(root: string) {
  try {
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      return { root, released: false, remaining: null, errorCode: 'invalid-resource-root' };
    }
    const remaining = (await readdir(root)).sort();
    return { root, released: remaining.length === 0, remaining };
  } catch (error) {
    return errorCode(error) === 'ENOENT' ? { root, released: true, remaining: [] }
      : { root, released: false, remaining: null, errorCode: errorCode(error) ?? 'resource-audit-failed' };
  }
}

export function validationEnvironment(inherited: NodeJS.ProcessEnv, configured: NodeJS.ProcessEnv = {}, platform = process.platform): NodeJS.ProcessEnv {
  if (platform !== 'win32') return { ...inherited, ...configured };
  const normalized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(inherited)) {
    const name = /^(?:MEDIAMANAGER_.*|NODE_OPTIONS|NODE_PATH|TZ)$/iu.test(key) ? key.toUpperCase() : key;
    normalized[name] = value;
  }
  return { ...normalized, ...configured };
}

export function recordedValidationConfiguration(environment: NodeJS.ProcessEnv) {
  return Object.fromEntries(Object.entries(environment).filter(([key]) => key === 'TZ' || key.startsWith('MEDIAMANAGER_'))
    .map(([key, value]) => [key, /PASSWORD|TOKEN|SECRET|POSTGRES|API_?KEY|CREDENTIAL/iu.test(key) ? { configured: Boolean(value) } : value]));
}

export function fullProfileRuntimeInjection(environment: NodeJS.ProcessEnv, execArgv = process.execArgv) {
  const values = [];
  for (const key of ['NODE_OPTIONS', 'NODE_PATH']) if (environment[key]) values.push(key);
  const injectionOptions = new Set(['--import', '--require', '-r', '--loader', '--experimental-loader']);
  for (let index = 0; index < execArgv.length; index++) {
    const argument = execArgv[index];
    const option = argument.split('=', 1)[0];
    if (injectionOptions.has(option)) values.push(`execArgv:${option}`);
  }
  return [...new Set(values)].sort();
}

export function toolVersionArguments(name: string) {
  if (name === 'ssh') return ['-V'];
  if (name === 'openssl') return ['version'];
  if (name === 'dotnet' || name === 'git') return ['--version'];
  if (name === 'ffmpeg' || name === 'ffprobe') return ['-version'];
  return null;
}

export function argumentsFor(argv: string[]) {
  const options: { profile: string; output: string | null; config: string | null; preflightOnly: boolean;
    tests: string[]; concurrency: number; fullShard?: number } = {
    profile: 'base', output: null, config: null, preflightOnly: false, tests: [], concurrency: 1,
  };
  let shard: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--') { options.tests = argv.slice(index + 1); break; }
    if (argument === '--preflight-only') options.preflightOnly = true;
    else if (['--profile', '--output', '--config', '--concurrency', '--full-shard'].includes(argument)) {
      const value = argv[++index];
      if (!value) throw new Error(`Missing value for ${argument}.`);
      if (argument === '--profile') options.profile = value;
      else if (argument === '--output') options.output = value;
      else if (argument === '--config') options.config = value;
      else if (argument === '--concurrency') options.concurrency = Number(value);
      else shard = value;
    } else throw new Error(`Unknown argument: ${argument}.`);
  }
  if (!['base', 'full'].includes(options.profile)) throw new Error('Profile must be base or full.');
  if (options.profile === 'full' && options.tests.length) {
    throw new Error('The full profile cannot be combined with an explicit test subset.');
  }
  if (shard !== undefined) {
    if (options.profile !== 'full' || !/^[1-5]$/u.test(shard)) {
      throw new Error(`A full shard must be between 1 and ${fullShardCount} and requires the full profile.`);
    }
    options.fullShard = Number(shard);
  }
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1) throw new Error('Concurrency must be a positive integer.');
  return options;
}

async function readConfig(filename: string | null): Promise<NodeJS.ProcessEnv> {
  if (!filename) return {};
  const config = JSON.parse(await readFile(path.resolve(repositoryRoot, filename), 'utf8'));
  if (config.schemaVersion !== 1 || typeof config.environment !== 'object' || !config.environment || Array.isArray(config.environment)) {
    throw new Error('Configuration requires schemaVersion: 1 and an environment object.');
  }
  for (const [key, value] of Object.entries(config.environment)) {
    if (!(key === 'TZ' || /^MEDIAMANAGER_[A-Z0-9_]+$/u.test(key)) || typeof value !== 'string') {
      throw new Error(`Invalid validation environment entry: ${key}.`);
    }
  }
  return config.environment;
}

export async function preflight(testPaths: string[], dependencies: Pick<Inventory, 'entries'>, environment: NodeJS.ProcessEnv, { fullProfile = false } = {}) {
  const selected = dependencyClosure(dependencies, testPaths);
  const requiredServices: string[] = [...new Set<string>(selected.flatMap(entry => entry.services))].sort();
  const needsLifecyclePostgres = ['win32', 'darwin'].includes(process.platform)
    && selected.some(entry => entry.path === 'tests/core/system-lifecycle-process.test.ts');
  if (needsLifecyclePostgres) requiredServices.push('lifecyclePostgres');
  const services: ServiceProbe[] = [];
  for (const name of requiredServices) {
    const lifecyclePostgres = name === 'lifecyclePostgres';
    const variable = lifecyclePostgres ? 'MEDIAMANAGER_TEST_LIFECYCLE_POSTGRES' : dependencyVariables[name as keyof typeof dependencyVariables];
    const value = environment[variable];
    let result: ServiceProbe = { name, variable, configured: Boolean(value), available: false };
    if (value && (name === 'postgres' || lifecyclePostgres)) {
      const { default: pg } = await import('pg');
      const client = new pg.Client({ connectionString: value, connectionTimeoutMillis: 5000 });
      try {
        await client.connect();
        const response = await client.query('SELECT version() AS version, current_database() AS database, current_user AS role, '
          + 'inet_server_addr()::text AS address, inet_server_port() AS port, pg_postmaster_start_time() AS started_at');
        result.version = response.rows[0].version;
        result.identity = response.rows[0];
        if (needsLifecyclePostgres) {
          const { rows: [cluster] } = await client.query(`SELECT system_identifier::text,
            current_setting('server_version_num')::integer AS server_version_num,
            current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS synchronous_commit,
            current_setting('full_page_writes') AS full_page_writes FROM pg_control_system()`);
          Object.assign(response.rows[0], cluster);
          if (lifecyclePostgres && (Math.trunc(cluster.server_version_num / 10000) !== 17
            || [cluster.fsync, cluster.synchronous_commit, cluster.full_page_writes].some(value => value !== 'on')
            || !/^127\.0\.0\.1(?:\/32)?$/u.test(response.rows[0].address ?? '')
            || cluster.system_identifier === services.find(service => service.name === 'postgres')?.identity?.system_identifier)) {
            throw Object.assign(new Error('The lifecycle fixture requires an independent durable loopback PostgreSQL 17 cluster.'),
              { code: 'lifecycle-postgres-isolation-required' });
          }
        }
        result.available = true;
      } catch (error) { result.errorCode = errorCode(error); }
      finally { await client.end().catch(() => {}); }
    } else if (value && name === 'dvdReference') {
      try {
        const supplied = await dvdReferenceInputs(environment);
        result = { ...result, ...await describeFile(supplied.filename), mediaRoot: supplied.mediaRoot,
          sourceSha256: supplied.receipt.download.sha256, completeOriginalDvd: true };
      } catch (error) { result.errorCode = errorCode(error); result.error = errorMessage(error); }
    } else if (value && name === 'blurayReference') {
      try {
        const supplied = await blurayReferenceInputs(environment);
        result = { ...result, ...await describeFile(supplied.filename), mediaRoot: supplied.mediaRoot,
          sourceSha256: supplied.receipt.download.sha256, completeOriginalBluray: true };
      } catch (error) { result.errorCode = errorCode(error); result.error = errorMessage(error); }
    } else if (value) {
      const description = await describeFile(path.resolve(repositoryRoot, value), { recursive: false });
      result = { ...result, ...description };
    }
    services.push(result);
  }
  const tools = [];
  const names = [...new Set(selected.flatMap(entry => entry.tools))].sort();
  for (const name of names) {
    let executable = validationExecutable(name, environment);
    // Executable aliases follow the OS loader. Bind the actual program on each
    // capture; ordinary source and recorded inputs still reject links.
    try { executable = await realpath(executable); }
    catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(errorCode(error) ?? '')) throw error; }
    const description = await describeFile(executable, { recursive: false });
    const args = toolVersionArguments(name);
    const spawnOptions = { cwd: repositoryRoot, env: environment, windowsHide: true, encoding: 'utf8' as const, timeout: 10000 };
    let result = null;
    if (description.available && args && name === 'dotnet') {
      result = spawnSync(validationExecutable('dotnet', environment), ['--version'], spawnOptions);
    } else if (description.available && args && name === 'git') {
      result = spawnSync(validationExecutable('git', environment), ['--version'], spawnOptions);
    } else if (description.available && args && name === 'ffmpeg') {
      result = spawnSync(validationExecutable('ffmpeg', environment), ['-version'], spawnOptions);
    } else if (description.available && args && name === 'ffprobe') {
      result = spawnSync(validationExecutable('ffprobe', environment), ['-version'], spawnOptions);
    } else if (description.available && args && name === 'openssl') {
      result = spawnSync(validationExecutable('openssl', environment), ['version'], spawnOptions);
    } else if (description.available && args && name === 'ssh') {
      result = spawnSync(validationExecutable('ssh', environment), ['-V'], spawnOptions);
    }
    tools.push({ name, executable, available: description.available && (!result || result.status === 0),
      ...(description.kind === 'file' ? { sha256: description.sha256, bytes: description.bytes } : {}),
      ...(result ? { version: (result.stdout || result.stderr || '').split(/\r?\n/u)[0] } : {}),
      ...(result?.error ? { errorCode: errorCode(result.error) } : {}) });
  }
  const unavailableReferences = selected.flatMap(entry => entry.declaredReferences
    .filter(reference => reference.required && !reference.dynamic && reference.available === false).map(reference => ({ consumer: entry.path, ...reference })));
  const unresolvedExecutables = selected.flatMap(entry => (entry.unresolvedExecutables || [])
    .map(executable => ({ consumer: entry.path, ...executable })));
  const runtimeInjection = fullProfile ? fullProfileRuntimeInjection(environment) : [];
  return { services, tools, unavailableReferences, unresolvedExecutables,
    conditionalRegistration: selected.filter(entry => entry.conditionalRegistration).map(entry => entry.path),
    runtimeInjection,
    ready: services.every(service => service.available) && tools.every(tool => tool.available)
      && unavailableReferences.length === 0 && unresolvedExecutables.length === 0
      && !selected.some(entry => entry.conditionalRegistration)
      && runtimeInjection.length === 0 };
}

function sameCandidate(left: Awaited<ReturnType<typeof candidateIdentity>>, right: Awaited<ReturnType<typeof candidateIdentity>>) {
  return left.head === right.head && left.entriesSha256 === right.entriesSha256
    && JSON.stringify(left.status) === JSON.stringify(right.status);
}

export function inventoryCandidateDifferences(dependencies: { entries: readonly { path: string; sha256: string }[] }, candidate: { entries: CandidateEntry[] }) {
  const candidateEntries = new Map(candidate.entries.map(entry => [entry.path.replaceAll('\\', '/'), entry]));
  return dependencies.entries.flatMap(entry => {
    const actual = candidateEntries.get(entry.path);
    if (!actual) return [{ path: entry.path, reason: 'missing-from-candidate' }];
    if (!actual.available) return [{ path: entry.path, reason: 'candidate-entry-unavailable' }];
    if (actual.sha256 !== entry.sha256) return [{ path: entry.path, reason: 'sha256-mismatch' }];
    return [];
  });
}

async function candidateIdentity() {
  const git = (args: string[]) => spawnSync('git', args, { cwd: repositoryRoot, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 60000 });
  const head = git(['rev-parse', 'HEAD']);
  const status = git(['status', '--porcelain=v1', '-z']);
  const files = git(['ls-files', '-c', '-o', '--exclude-standard', '-z']);
  const failed = [head, status, files].find(result => result.status !== 0);
  if (failed) throw new Error(`Cannot capture candidate Git identity (${errorCode(failed.error) ?? failed.status}).`);
  const sorted = withRuntimePaths(files.stdout.split('\0').filter(Boolean)).sort();
  const entries = new Array<CandidateEntry>(sorted.length);
  let cursor = 0;
  const workerCount = Math.min(16, Math.max(1, sorted.length));
  await Promise.all(Array.from({ length: workerCount }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= sorted.length) return;
      const filename = sorted[index];
      const description = await describeFile(path.resolve(repositoryRoot, filename));
      entries[index] = { path: filename, available: description.available,
        ...(description.kind === 'file' ? { sha256: description.sha256, bytes: description.bytes } : {}) };
    }
  }));
  return { head: head.stdout.trim(), status: status.stdout.split('\0').filter(Boolean), entries,
    entriesSha256: sha256(JSON.stringify(entries)) };
}

export async function prepareTestExecutionEnvironment(environment: NodeJS.ProcessEnv, output: string, selectionSha256: string) {
  // Fixed fixture names must belong to this execution, including each pair
  // round. Keep the provisioned inputs and the job's outer receipts unchanged.
  const testOutput = path.join(output, 'test-output');
  assertIsolatedOutput(testOutput, environment);
  await mkdir(testOutput);
  const execution = { ...environment, MEDIAMANAGER_VALIDATION_OUTPUT_ROOT: testOutput,
    MEDIAMANAGER_TEST_REGISTRATION_OUTPUT: path.join(output, 'test-registrations.json'),
    MEDIAMANAGER_TEST_REGISTRATION_ROOT: repositoryRoot,
    MEDIAMANAGER_TEST_SELECTION_FILE: path.join(output, 'test-selection.json'),
    MEDIAMANAGER_TEST_SELECTION_SHA256: selectionSha256,
    MEDIAMANAGER_TEST_RESOURCE_ROOT: path.join(output, 'test-resource-leases'),
    MEDIAMANAGER_TEST_FILE_DIAGNOSTICS_ROOT: path.join(output, 'test-files'),
    MEDIAMANAGER_TEST_DIAGNOSTICS_ROOT: path.join(output, 'execution-diagnostics') };
  const result: typeof execution & NodeJS.ProcessEnv = execution;
  return result;
}

export async function main(argv = process.argv.slice(2)) {
  const options = argumentsFor(argv);
  const environment = validationEnvironment(process.env, await readConfig(options.config));
  const phase = <T>(label: string, operation: () => T | Promise<T>) => validationPhase(label, operation, { environment });
  const output = options.output ? path.resolve(repositoryRoot, options.output)
    : path.join(validationOutputRoot(environment), `${new Date().toISOString().replaceAll(/[:.]/gu, '-')}-${process.pid}`);
  assertIsolatedOutput(output, environment);
  await mkdir(path.dirname(output), { recursive: true });
  await mkdir(output);
  const candidateBeforeInventory = await phase('prepare candidate identity', () => candidateIdentity());
  const dependencies = await phase('prepare dependency inventory', () => inventory(environment));
  const discovered = dependencies.entries.filter(entry => entry.test).map(entry => entry.path).sort();
  const partition = options.fullShard ? fullPartition(discovered, options.fullShard) : null;
  const selected = (partition ? partition.assigned : options.tests.length ? options.tests : options.profile === 'full' ? discovered : baseTests)
    .map(filename => path.relative(repositoryRoot, path.resolve(repositoryRoot, filename)).replaceAll('\\', '/'));
  if (selected.length === 0 || selected.some(filename => !discovered.includes(filename))) throw new Error('Every selected path must name a discovered test file.');
  const notSelected = discovered.filter(filename => !selected.includes(filename));
  const inputs = await phase('prepare tool and service preflight', () => preflight(selected, dependencies, environment, { fullProfile: options.profile === 'full' }));
  const inputIdentity = await phase('prepare input identity', () => captureInputIdentity({ selected, dependencies, preflight: inputs, environment }));
  const candidate = await phase('prepare frozen candidate identity', () => candidateIdentity());
  const candidatePreparationStable = sameCandidate(candidateBeforeInventory, candidate);
  const inventoryDifferences = inventoryCandidateDifferences(dependencies, candidate);
  const expectedTests = candidate.entries.map(entry => entry.path.replaceAll('\\', '/')).filter(isTestFile);
  const missingTests = expectedTests.filter(filename => !discovered.includes(filename));
  const allDiscoveredSelected = notSelected.length === 0;
  const scopeComplete = options.profile !== 'full' || (allDiscoveredSelected || partition !== null) && missingTests.length === 0
    && candidatePreparationStable && inventoryDifferences.length === 0;
  let counts: TapCounts | undefined;
  const record = { schemaVersion: 1, startedAt: new Date().toISOString(), profile: options.profile,
    outcome: 'incomplete', executed: false, phaseAcceptance: false, selected, notSelected,
    allDiscoveredSelected, missingTests, candidatePreparationStable, inventoryDifferences, scopeComplete,
    fullPartition: partition, testConcurrency: options.concurrency,
    node: process.version, executable: process.execPath, platform: process.platform, architecture: process.arch,
    timezone: environment.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone,
    configuration: recordedValidationConfiguration(environment),
    candidateEntriesSha256: candidate.entriesSha256, currentInputEntriesSha256: inputIdentity.entriesSha256,
    preflight: inputs };
  const save = (name: string, value: unknown) => writeFile(path.join(output, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  await save('inventory.json', dependencies);
  await save('candidate.json', candidate);
  await save('inputs-before.json', inputIdentity);
  if (!options.preflightOnly && inputIdentity.currentReleaseInputReady && scopeComplete) {
    const registrationOutput = path.join(output, 'test-registrations.json');
    const testResourceRoot = path.join(output, 'test-resource-leases');
    const selectionFile = path.join(output, 'test-selection.json');
    const selectionBytes = JSON.stringify({ files: selected, concurrency: options.concurrency }, null, 2) + '\n';
    const selectionSha256 = sha256(selectionBytes);
    await writeFile(selectionFile, selectionBytes, { flag: 'wx' });
    const args = [testLauncher, selectionFile, selectionSha256];
    Object.assign(record, { command: { executable: process.execPath, args, selectionFile, selectionSha256 } });
    const childEnvironment = await prepareTestExecutionEnvironment(environment, output, selectionSha256);
    const raw = createWriteStream(path.join(output, 'test.tap'), { flags: 'wx' });
    const errors = createWriteStream(path.join(output, 'stderr.txt'), { flags: 'wx' });
    const code = await phase(`execute ${selected.length} test files`, async () => {
      let child: ChildProcessByStdio<null, Readable, Readable> | undefined;
      let forward: ReturnType<typeof progressForwarder> | undefined;
      const streams = Promise.all([raw, errors].map(stream => new Promise<void>((resolve, reject) => {
        stream.once('finish', resolve);
        stream.once('close', resolve);
        stream.once('error', error => {
          try { child?.kill(); } catch { }
          reject(error);
        });
      })));
      streams.catch(() => {});
      try {
        child = spawn(process.execPath, args, { cwd: repositoryRoot, env: childEnvironment,
          windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        child.stdout.pipe(raw);
        child.stderr.pipe(errors);
        forward = progressForwarder({ environment, selected });
        child.stderr.on('data', forward);
        const active = child;
        const exitCode = await new Promise<number | null>((resolve, reject) => { active.once('error', reject); active.once('close', resolve); });
        await streams;
        return exitCode;
      } catch (error) {
        raw.destroy();
        errors.destroy();
        await Promise.allSettled([streams]);
        throw error;
      } finally {
        if (child && forward) child.stderr.removeListener('data', forward);
      }
    });
    counts = parseTapSummary(await readFile(path.join(output, 'test.tap'), 'utf8'));
    Object.assign(record, { executed: true, exitCode: code, counts });
    let registration: { files: unknown[]; missing: string[]; errorCode?: string } = { files: [], missing: selected };
    try { registration = JSON.parse(await readFile(registrationOutput, 'utf8')); }
    catch (error) { registration.errorCode = errorCode(error); }
    const registrationComplete = registration.missing.length === 0
      && registration.files.length === selected.length;
    const testResources = await phase('audit test resource leases', () => auditTestResourceLeases(testResourceRoot));
    const candidateBeforeAfterInventory = await phase('audit candidate identity', () => candidateIdentity());
    const dependenciesAfter = await phase('audit dependency inventory', () => inventory(environment));
    const preflightAfter = await phase('audit tool and service preflight', () => preflight(selected, dependenciesAfter, environment, { fullProfile: options.profile === 'full' }));
    const inputsAfter = await phase('audit input identity', () => captureInputIdentity({ selected, dependencies: dependenciesAfter, preflight: preflightAfter, environment }));
    const after = await phase('audit final candidate identity', () => candidateIdentity());
    const inventoryDifferencesAfter = inventoryCandidateDifferences(dependenciesAfter, after);
    const candidateUnchanged = sameCandidate(candidate, candidateBeforeAfterInventory)
      && sameCandidate(candidateBeforeAfterInventory, after) && inventoryDifferencesAfter.length === 0;
    await save('candidate-after.json', after);
    await save('inputs-after.json', inputsAfter);
    const currentInputUnchanged = inputsUnchanged(inputIdentity, inputsAfter);
    Object.assign(record, { testRegistrations: registration, registrationComplete, testResources, preflightAfter,
      inventoryDifferencesAfter, candidateUnchanged, currentInputUnchanged, currentInputEntriesSha256After: inputsAfter.entriesSha256 });
    record.scopeComplete &&= registrationComplete;
    record.outcome = resultOutcome(code, counts, { candidateUnchanged, currentInputUnchanged,
      currentReleaseInputReady: inputsAfter.currentReleaseInputReady, scopeComplete: record.scopeComplete,
      registrationComplete, testResourcesReleased: testResources.released });
  }
  await save('result.json', { ...record, finishedAt: new Date().toISOString() });
  console.log(JSON.stringify({ output, outcome: record.outcome, executed: record.executed, counts,
    selected: selected.length, notSelected: record.notSelected.length,
    currentReleaseInputReady: inputIdentity.currentReleaseInputReady }, null, 2));
  return record.outcome === 'passed' ? 0 : 2;
}

if (isCliEntry(import.meta)) {
  main().then(code => { process.exitCode = code; }).catch(error => { console.error(error.message); process.exitCode = 2; });
}
