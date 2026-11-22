import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import { createHash, pbkdf2, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createPasswordHash, parsePasswordHash, serializePasswordHash } from '../../src/core/password.js';
import { parseLosslessJson, stringifyNativeJson, withNativeFloats } from '../../src/core/json.js';
import { parseConfigurationXml } from '../../src/core/configuration-xml.js';
import { ServerConfigurationStore } from '../../src/core/server-configuration-store.js';
import { ScheduledTaskFileStore } from '../../src/tasks/scheduled-task-store.js';
import { serializePlaylistFile } from '../../src/library/playlist-file.js';
import { convertSubtitle } from '../../src/playback/subtitles.js';
import { describeFile } from '../../tools/validation/inventory.ts';
import { verifyNativeBuild } from '../../tools/validation/native-build-inputs.ts';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot, assertValidationOutputChild } from '../../tools/validation/paths.ts';
import { localStateStorage } from '../helpers/local-state-storage.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
const profileUrl = new URL('./fixtures/readers/current-profile.json', import.meta.url);
const sha256 = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const derive = promisify(pbkdf2);
const errorObservation = (error: { name: unknown; message: unknown; status: unknown; }) => ({ name: error.name, message: error.message, status: error.status ?? null });
export const taskId = '97230000000000000000000000000001';

export function publicJsonBoundary() {
  return withNativeFloats({ Value: 1.00000006, NegativeZero: -0, NegativeDoubleZero: -0,
    MinTicks: -(2n ** 63n), MaxTicks: 2n ** 63n - 1n, Date: '2026-10-11T01:02:03.1234567Z', Missing: null,
    Dictionary: new Map([['Null', null], ['Tmdb', '123']] satisfies [unknown, unknown][]), Values: [null, '\uD800'],
    InvalidKey: new Map([['\uD800', '\uD800']] satisfies [unknown, unknown][]) }, ['Value', 'NegativeZero']);
}

export function subtitleObservation(text: string, format: string, options = { copyTimestamps: true }) {
  try {
    return { json: convertSubtitle(text, format, 'json', options),
      rewritten: convertSubtitle(text, format, format, options), error: null };
  } catch (error) { return { json: null, rewritten: null, error: errorObservation((error as { name: unknown; message: unknown; status: unknown; })) }; }
}

export function functionalSubtitle(observation: { error: unknown; json: string | null }) {
  return { failed: Boolean(observation.error), cues: observation.json == null ? null
    : (parseLosslessJson(observation.json)! as { TrackEvents: Array<{ Text: string; }> }).TrackEvents.map((cue) => ({ ...cue, Text: cue.Text.replace(/\r\n|\r/gu, '\n') })) };
}

export function configurationValues(value: Record<string, unknown>) {
  return Object.fromEntries(['ServerName', 'UICulture', 'MetadataCountryCode', 'ContentTypes'].map(name => [name, value[name]] as const));
}

type InputSources = {
  scenarios: typeof import('./fixtures/readers/current/input.json');
  writerScenarios: typeof import('./fixtures/readers/current/writer-input.json');
  subtitleTimeMaps: typeof import('./fixtures/readers/current/timestamp-map-input.json');
};
type ReaderInput = InputSources['scenarios'] & { subtitleTimeMaps: InputSources['subtitleTimeMaps'] };
type SubtitleResult = ReturnType<typeof subtitleObservation>;
interface Candidate {
  passwords: { name: string; password: string; hash: string }[];
  tasks: { name: string; kind: string; filename: string; text: string }[];
  configurations: { name: string; xml: string; filename?: string }[];
  playlists: { name: string; path: string; bytes: string }[];
  subtitles: (Pick<ReaderInput['subtitles'][number], 'name' | 'format' | 'originalName'> & SubtitleResult)[];
  subtitleTimeMaps: (Pick<ReaderInput['subtitleTimeMaps'][number], 'name' | 'format' | 'options'> & SubtitleResult)[];
  jsonBoundary: ReturnType<typeof stringifyNativeJson>;
}

async function prepareCandidate(input: ReaderInput, writerInput: InputSources['writerScenarios'], output: string) {
  const root = path.join(output, 'candidate');
  await mkdir(root);
  const candidate: Candidate = {
    passwords: [], tasks: [], configurations: [], playlists: [], subtitles: [], subtitleTimeMaps: [],
    jsonBoundary: stringifyNativeJson(publicJsonBoundary())
  };
  for (const sample of input.passwords) {
    let hash: Awaited<ReturnType<typeof createPasswordHash>> | ReturnType<typeof serializePasswordHash>;
    if (sample.name === 'node-csprng') hash = await createPasswordHash(sample.password);
    else {
      const { id, salt, parameters } = parsePasswordHash(sample.hash);
      hash = serializePasswordHash({ id, salt, parameters,
        hash: await derive(sample.password, salt, Number(parameters.get('iterations')), 64, 'sha512') });
    }
    candidate.passwords.push({ name: sample.name, password: sample.password, hash });
  }
  const taskStore = new ScheduledTaskFileStore({ taskId, programDataPath: path.join(root, 'tasks/data'),
    configurationDirectoryPath: path.join(root, 'tasks/config') });
  try {
    for (const sample of input.tasks) {
      const value = parseLosslessJson(sample.text), triggers = sample.kind === 'triggers';
      await taskStore[triggers ? 'saveTriggers' : 'saveHistory'](value);
      const filename = triggers ? taskStore.configurationPath : taskStore.historyPath;
      candidate.tasks.push({ name: sample.name, kind: sample.kind, filename, text: await readFile(filename, 'utf8') });
    }
  } finally { await taskStore.close(); }
  const configurationDirectory = path.join(root, 'configuration');
  await mkdir(configurationDirectory);
  const filename = path.join(configurationDirectory, 'system.xml');
  await writeFile(filename, input.configurations[0].xml, { flag: 'wx' });
  const configuration = parseConfigurationXml(Buffer.from(input.configurations[0].xml), 'server');
  const storage = await localStateStorage(root);
  const programDataPath = path.join(root, 'configuration-data');
  const store = new ServerConfigurationStore({ configuration: configuration as import('../../src/core/server-configuration-store.js').ServerConfigurationValues, configurationDirectoryPath: configurationDirectory,
    applicationPaths: { programDataPath, defaultMetadataPath: path.join(programDataPath, 'metadata'),
      metadataPath: path.join(programDataPath, 'metadata'), cachePath: path.join(programDataPath, 'cache') },
    metadataFileSystem: storage.fileSystem });
  try { await store.initialize(); await store.updateContentTypes(() => input.contentTypes); }
  finally { try { await store.close(); } finally { await storage.close(); } }
  candidate.configurations.push(input.configurations[0], { name: input.configurations[1].name, filename,
    xml: await readFile(filename, 'utf8') });
  for (const sample of input.playlists) {
    const extension = path.extname(sample.path);
    const playlistPath = writerInput.playlistRoot + '\\lists\\node' + extension;
    const children = writerInput.children.map((item) => ({ ...item, Path: writerInput.playlistRoot + '\\' + item.Path,
      RunTimeTicks: BigInt(item.RunTimeTicks) }));
    let text = serializePlaylistFile(playlistPath, writerInput.links.map(index => children[index]), { windows: true })!.toString('utf8');
    if (sample.name.includes('reordered')) text = text.replace(/<media ([^>]+) \/>/gu, (_, attributes) =>
      '<media ' + attributes.match(/[A-Za-z]+="[^"]*"/gu).reverse().join(' ') + ' />');
    if (sample.name.endsWith('bom-lf')) text = '\uFEFF' + text.replaceAll('\r\n', '\n');
    candidate.playlists.push({ name: sample.name, path: sample.path, bytes: Buffer.from(text).toString('base64') });
  }
  for (const sample of input.subtitles) candidate.subtitles.push({ name: sample.name, format: sample.format,
    originalName: sample.originalName, ...subtitleObservation(sample.text, sample.format) });
  for (const sample of input.subtitleTimeMaps) candidate.subtitleTimeMaps.push({ name: sample.name, format: sample.format,
    options: sample.options, ...subtitleObservation(sample.text, sample.format, sample.options) });
  return candidate;
}

let pending: ReturnType<typeof captureCurrentReaders> | undefined;
export const currentReaders = () => pending ??= captureCurrentReaders();

async function captureCurrentReaders() {
  const profile: typeof import('./fixtures/readers/current-profile.json') = JSON.parse(await readFile(profileUrl, 'utf8'));
  assert.equal(profile.schemaVersion, 1);
  const output = path.join(validationOutputRoot(), 'consumer-readers-current-' + randomUUID());
  assertValidationOutputChild(output);
  await mkdir(output);
  const initialReport = { schemaVersion: 1, scope: profile.scope, inputs: [] as Array<{ available: true; kind: "file"; bytes: number; sha256: string; filename: string; role: string; }>, sourceBindings: [] as Array<{ relativePath: string; source: unknown }>,
    nativeExecutionRecorded: false, phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & {
    build?: { identitySha256: string; runtimeEntriesSha256: unknown; receipt: Awaited<ReturnType<typeof describeFile>> };
    consumerInput?: Awaited<ReturnType<typeof describeFile>>;
    capture?: { record: unknown; observation: Awaited<ReturnType<typeof describeFile>> };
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
    const readInput = async <Role extends keyof InputSources>(role: Role): Promise<InputSources[Role]> => {
      const entry = profile.inputs.find(value => value.role === role);
      assert.ok(entry, 'Missing reader fixture ' + role);
      return JSON.parse(await readFile(new URL(entry.filename, profileUrl), 'utf8'));
    };
    const input = { ...await readInput('scenarios'), subtitleTimeMaps: await readInput('subtitleTimeMaps') };
    const writerInput = await readInput('writerScenarios');
    const groups = Object.keys(profile.cases) as (keyof typeof profile.cases)[];
    for (const kind of groups) {
      const count = profile.cases[kind];
      assert.equal(input[kind].length, count, kind);
      assert.equal(new Set(input[kind].map((sample: { name: unknown }) => sample.name)).size, count, kind + ' distinct names');
    }
    const build = await verifyNativeBuild();
    report.build = { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256,
      receipt: await describeFile(path.join(build.root, 'receipts/build-receipt.json')) };
    const sources = JSON.parse(await readFile(path.join(build.root, 'source-offer/jellyfin-source-manifest.json'), 'utf8'));
    for (const relative of profile.sourcePaths) {
      const pinned = sources.files.find((entry: { path: string }) => entry.path === relative);
      assert.ok(pinned, 'The designated source offer must include ' + relative);
      const source = await describeFile(path.join(build.root, 'source', relative));
      assert.equal(source.sha256, pinned.sha256, relative);
      report.sourceBindings.push({ relativePath: relative, source });
    }
    const candidate = await prepareCandidate(input, writerInput, output);
    const observations = { input, candidate };
    const inputFile = path.join(output, 'consumer-input.json'), bytes = Buffer.from(JSON.stringify(observations, null, 2) + '\n');
    await writeFile(inputFile, bytes, { flag: 'wx' });
    report.consumerInput = await describeFile(inputFile);
    const project = fileURLToPath(new URL(profile.inputs.find(entry => entry.role === 'oracleProject')!.filename, profileUrl));
    const directory = path.join(output, 'native');
    const record = await recordOracle({ project, output: directory, args: [inputFile, '{output}/native.json'] });
    const nativeFile = path.join(directory, 'native.json'), nativeBytes = await readFile(nativeFile), native = JSON.parse(nativeBytes.toString('utf8'));
    report.capture = { record, observation: await describeFile(nativeFile) };
    assert.equal(record.passed, true); assert.equal(record.build.status, 0); assert.equal(record.process!.status, 0);
    assert.equal(record.outputs.find(entry => entry.filename === nativeFile)?.sha256, sha256(nativeBytes));
    assert.equal(native.actualExecution, true); assert.equal(native.inputSha256, sha256(bytes));
    for (const assembly of native.assemblies) {
      const bound = await describeFile(path.join(build.runtime, assembly.name + '.dll'));
      assert.equal(bound.available, true, assembly.name); assert.equal(bound.sha256, assembly.sha256, assembly.name);
    }
    for (const kind of groups) {
      assert.deepEqual(native[kind].map((result: { name: unknown }) => result.name), candidate[kind].map((sample) => sample.name), kind);
    }
    report.nativeExecutionRecorded = true;
    const recordCandidate = async (label: string, values: unknown) => {
      assert.match(label, /^[a-zA-Z0-9_.-]+$/u);
      await writeFile(path.join(output, 'candidate-' + label + '.json'), JSON.stringify(values,
        (_, value) => typeof value === 'bigint' ? JSON.rawJSON(value.toString()) : value, 2) + '\n', { flag: 'wx' });
    };
    return { input, writerInput, candidate, native, output, report, recordCandidate };
  } catch (error) {
    report.error = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') };
    throw error;
  } finally {
    await writeFile(path.join(output, 'capture-report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  }
}
