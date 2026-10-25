import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describeFile, describeRegularFile, sha256, type FileDescription } from './file-inputs.ts';
import { assertIsolatedOutput, repositoryRoot, validationExecutable } from './paths.ts';
import { observeExecutionPhase } from './execution-diagnostics.ts';
import { prepareNativeApplicationData } from './native-application-data.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];

interface BuildOptions { project: string; output: string; environment?: NodeJS.ProcessEnv }
interface RecordOptions { output: string; args?: string[]; processTimeoutMs?: number; isolateApplicationData?: boolean }
function errorCode(error: unknown) {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
}

function validateProcessTimeout(processTimeoutMs: number) {
  if (!Number.isSafeInteger(processTimeoutMs) || processTimeoutMs < 1) throw new TypeError('The oracle process timeout must be a positive safe integer.');
}

async function oracleSourceFiles(project: string) {
  const directory = path.dirname(project);
  const sourceNames = (await readdir(directory)).filter(name => name.endsWith('.cs')).sort();
  return [project, path.join(repositoryRoot, 'tests/Directory.Build.props'),
    ...sourceNames.map(name => path.join(directory, name))];
}

async function buildOracle({ project, output, environment }: Required<BuildOptions>) {
  project = path.resolve(repositoryRoot, project);
  output = path.resolve(repositoryRoot, output);
  assertIsolatedOutput(output, environment);
  const dotnet = await realpath(validationExecutable('dotnet', environment));
  const launch = (args: string[], timeout: number, processEnvironment = environment) => spawnSync(dotnet, args, { cwd: repositoryRoot, env: processEnvironment,
    windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout });
  const name = path.basename(project, '.csproj');
  await mkdir(path.dirname(output), { recursive: true });
  await mkdir(output);
  const sourceFiles = await oracleSourceFiles(project);
  const sources = await Promise.all(sourceFiles.map(describeRegularFile));
  const isolatedProject = path.join(output, 'project');
  await mkdir(isolatedProject);
  await observeExecutionPhase('oracle.copy.sources', async () => {
    for (const source of sourceFiles) await copyFile(source, path.join(isolatedProject, path.basename(source)));
  }, { environment, fixture: project });
  const buildArgs = ['build', path.join(isolatedProject, path.basename(project)), '-c', 'Release', '--nologo', '-v', 'minimal',
    '-p:UseSharedCompilation=false',
    `-p:BaseOutputPath=${path.join(output, 'bin')}${path.sep}`,
    `-p:BaseIntermediateOutputPath=${path.join(output, 'obj')}${path.sep}`];
  const build = await observeExecutionPhase('oracle.build', () => launch(buildArgs, 120000), { environment, fixture: project,
      resultKind: value => value.status === 0 && !value.error ? 'succeeded' : 'failed' });
  await writeFile(path.join(output, 'build.stdout.txt'), build.stdout || '', { flag: 'wx' });
  await writeFile(path.join(output, 'build.stderr.txt'), build.stderr || '', { flag: 'wx' });
  const dll = path.join(output, 'bin/Release/net10.0', name + '.dll');
  return { project, output, environment, dotnet, launch, sourceFiles, sources, isolatedProject, buildArgs, build, dll };
}

async function executeOracle(context: Awaited<ReturnType<typeof buildOracle>>,
  { output, args, processTimeoutMs }: Required<Pick<RecordOptions, 'output' | 'args' | 'processTimeoutMs'>>) {
  const { project, environment, dotnet, launch, sources, buildArgs, build, dll } = context;
  const processArgs = [dll, ...args.map(argument => argument.replaceAll('{output}', output))];
  const run = build.status === 0 ? await observeExecutionPhase('oracle.process', () => launch(processArgs, processTimeoutMs, environment), { environment, fixture: project,
      resultKind: value => value.status === 0 && !value.error ? 'succeeded' : 'failed' }) : null;
  if (run) {
    await writeFile(path.join(output, 'stdout.txt'), run.stdout || '', { flag: 'wx' });
    await writeFile(path.join(output, 'stderr.txt'), run.stderr || '', { flag: 'wx' });
  }
  const outputNames = (await readdir(output, { withFileTypes: true }))
    .filter(entry => entry.isFile()).map(entry => entry.name).sort();
  const outputs = [];
  for (const name of outputNames) outputs.push(await describeFile(path.join(output, name)));
  const record = { schemaVersion: 1, recordedAt: new Date().toISOString(), project, dotnet: await describeFile(dotnet),
    node: process.version, timezone: environment.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone,
    jellyfinDll: environment.MEDIAMANAGER_JELLYFIN_DLL ? await describeFile(environment.MEDIAMANAGER_JELLYFIN_DLL) : null,
    sourceFiles: sources, sourceFilesSha256: sha256(JSON.stringify(sources)),
    build: { args: buildArgs, status: build.status, signal: build.signal, errorCode: errorCode(build.error) },
    process: run ? { args: processArgs, pid: run.pid, status: run.status, signal: run.signal, errorCode: errorCode(run.error), timeoutMs: processTimeoutMs } : null,
    outputs, oracleAssembly: build.status === 0 ? await describeFile(dll) : null,
    passed: !build.error && build.status === 0 && !run?.error && run?.status === 0 };
  return record;
}

async function publishRecord<T extends { passed: boolean }>(output: string, record: T) {
  await writeFile(path.join(output, 'record.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
  if (!record.passed) throw new Error(`Oracle failed; see ${path.join(output, 'record.json')}.`);
  return record;
}

export async function recordOracle({ project, output, args = [], environment = process.env, processTimeoutMs = 120000 }: BuildOptions & RecordOptions) {
  validateProcessTimeout(processTimeoutMs);
  const context = await buildOracle({ project, output, environment: { ...environment } });
  return publishRecord(context.output, await executeOracle(context, { output: context.output, args, processTimeoutMs }));
}

function assertSameDescriptor(actual: FileDescription | undefined, expected: FileDescription) {
  if (!actual?.available || actual.kind !== expected.kind || actual.filename !== expected.filename
    || expected.kind === 'file' && (actual.kind !== 'file' || actual.bytes !== expected.bytes || actual.sha256 !== expected.sha256)) {
    throw new Error(`Prepared oracle input changed: ${expected.filename}`);
  }
  if (expected.kind === 'directory') {
    if (actual.kind !== 'directory' || !actual.entries || !expected.entries) throw new Error('Missing prepared oracle directory entries.');
    const members = new Map(actual.entries.map(entry => [entry.name, entry]));
    if (members.size !== expected.entries.length) throw new Error(`Prepared oracle membership changed: ${expected.filename}`);
    for (const entry of expected.entries) {
      const filename = path.join(expected.filename, entry.name), current = members.get(entry.name);
      assertSameDescriptor(current && { ...current, filename }, { ...entry, filename });
    }
  }
}

async function requiredDescriptor(filename: string) {
  const description = await describeFile(filename);
  if (!description.available || description.kind !== 'file' && description.kind !== 'directory') {
    throw new Error(`Prepared oracle input is not an ordinary file or directory: ${filename}`);
  }
  return description;
}

/** Build once for one capture; every record runs a fresh process in a new output directory. */
export async function compileOracle({ project, output, environment = process.env }: BuildOptions) {
  environment = { ...environment };
  const context = await buildOracle({ project, output, environment });
  const { sources, sourceFiles, isolatedProject, dotnet, dll, build, buildArgs } = context;
  const receiptFile = path.join(context.output, 'oracle-build.json');
  const isolatedSources = await Promise.all(sourceFiles.map(filename => requiredDescriptor(path.join(isolatedProject, path.basename(filename)))));
  for (const [index, source] of sources.entries()) {
    const copy = isolatedSources[index];
    assertSameDescriptor(await requiredDescriptor(source.filename), source);
    assertSameDescriptor({ ...copy, filename: source.filename }, source);
  }
  const artifacts = build.status === 0 && !build.error ? await requiredDescriptor(path.join(context.output, 'bin')) : null;
  const tool = await requiredDescriptor(dotnet);
  const jellyfinDll = environment.MEDIAMANAGER_JELLYFIN_DLL ? await requiredDescriptor(environment.MEDIAMANAGER_JELLYFIN_DLL) : null;
  const buildRecord = { schemaVersion: 1, kind: 'oracle-build', recordedAt: new Date().toISOString(), project: context.project,
    dotnet: tool, node: process.version, timezone: environment.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone,
    jellyfinDll, sourceFiles: sources, sourceFilesSha256: sha256(JSON.stringify(sources)), isolatedSources,
    build: { args: buildArgs, status: build.status, signal: build.signal, errorCode: errorCode(build.error) },
    logs: await Promise.all(['build.stdout.txt', 'build.stderr.txt'].map(name => requiredDescriptor(path.join(context.output, name)))),
    artifacts, oracleAssembly: artifacts ? await requiredDescriptor(dll) : null, passed: !build.error && build.status === 0 };
  await writeFile(receiptFile, JSON.stringify(buildRecord, null, 2) + '\n', { flag: 'wx' });
  if (!buildRecord.passed || artifacts?.kind !== 'directory') throw new Error(`Oracle build failed; see ${receiptFile}.`);
  const receipt = await requiredDescriptor(receiptFile);
  const fresh = async () => {
    const currentSources = await oracleSourceFiles(context.project);
    if (currentSources.length !== sourceFiles.length || currentSources.some(filename => !sourceFiles.includes(filename))) {
      throw new Error(`Prepared oracle source membership changed: ${context.project}`);
    }
    for (const expected of [...sources, ...isolatedSources, tool, ...(jellyfinDll ? [jellyfinDll] : []), ...buildRecord.logs, receipt]) {
      assertSameDescriptor(await requiredDescriptor(expected.filename), expected);
    }
    const currentArtifacts = await requiredDescriptor(artifacts.filename);
    assertSameDescriptor(currentArtifacts, artifacts);
    return { sourceFilesUnchanged: true, isolatedSourcesUnchanged: true, executableUnchanged: true,
      buildReceipt: receipt, artifactsSha256: currentArtifacts.kind === 'directory' ? currentArtifacts.entriesSha256 : undefined };
  };
  return { buildRecord: structuredClone(buildRecord), async record({ output, args = [], processTimeoutMs = 120000, isolateApplicationData = false }: RecordOptions) {
    validateProcessTimeout(processTimeoutMs);
    output = path.resolve(repositoryRoot, output);
    assertIsolatedOutput(output, environment);
    await mkdir(path.dirname(output), { recursive: true }); await mkdir(output);
    const applicationData = isolateApplicationData ? await prepareNativeApplicationData(output) : null;
    const executionContext = applicationData
      ? { ...context, environment: { ...environment, ...applicationData.runtimeEnvironment } } : context;
    const before = await fresh();
    const execution = await executeOracle(executionContext, { output, args, processTimeoutMs });
    const verification: { before: typeof before; after?: typeof before; failure?: { message: string; code?: string } } = { before };
    const record = { ...execution, ...(applicationData && { applicationData }), executionKind: 'prepared-build',
      build: { ...execution.build, executed: false, receipt }, verification };
    try { record.verification.after = await fresh(); }
    catch (error) {
      record.passed = false; record.verification.failure = { message: error instanceof Error ? error.message : String(error), code: errorCode(error) };
      try { await writeFile(path.join(output, 'record.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' }); }
      catch (recordingError) {
        throw new AggregateError([error, recordingError], 'Prepared oracle verification and failure recording failed.', { cause: error });
      }
      throw error;
    }
    return publishRecord(output, record);
  } };
}
