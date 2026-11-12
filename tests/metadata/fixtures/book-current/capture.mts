import assert from 'node:assert/strict';
import { createHash, randomUUID, type BinaryLike } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyNativeBuild } from '../../../../tools/validation/native-build-inputs.ts';
import { recordOracle } from '../../../../tools/validation/oracle.ts';
import { describeFile, type FileDescription } from '../../../../tools/validation/file-inputs.ts';
import { failureProperty } from '../../../../src/core/operation-failure.js';
import { fixtureObject, fixtureRows, fixtureString, requireFixture } from '../../../helpers/required-fixture.ts';
import { validationOutputRoot, assertValidationOutputChild } from '../../../../tools/validation/paths.ts';

interface BookInputs {
  dto: typeof import('./dto/input.json');
  lifecycle: typeof import('../book-lifecycle/input.json');
  owned: typeof import('../book-lifecycle/owned/input.json');
  order: typeof import('./order/input.json');
  directory: typeof import('../../../library/fixtures/book-directory-source/input.json');
}

type BookComponent = keyof BookInputs;
interface NativeBookCommon {
  actualExecution: boolean;
  inputSha256: string;
  assemblies: Array<{ name: string; sha256: string }>;
  nativeLibraries?: Array<{ name: string; path: string; sha256: string }>;
}

type BookItem = { Name: string | null; SeriesName: string | null };
type BookLifecycleRow = { name: string } & (
  | { kind: 'lookup'; lookup: unknown }
  | { kind: 'merge'; item: BookItem }
  | {
    kind: 'refresh';
    item: BookItem & { Overview: string | null };
    providerCalls: number;
    lookups: unknown[];
    saves: Array<BookItem & { Overview: string | null; reason: number }>;
    stampChanged: boolean;
    updateType: number | null;
    exception: string | null;
  }
);

interface OwnedCall {
  action: string;
  item: { extraType: string | null; type: string; path: string; name: string | null } | null;
}

interface NativeComponents {
  dto: { results: Array<{ name: string; SeriesName: string | null; wire: { SeriesName?: string } }> };
  lifecycle: { results: BookLifecycleRow[] };
  owned: { results: Array<{ name: string; exception: unknown; calls: OwnedCall[]; rows: Array<{ type: string; data: unknown }> }> };
  order: { exports: Array<{ Name: string }>; observed: Array<{ name: string; providers: Array<{ Name: string }> }> };
  directory: { results: Array<{ name: string; resolved: {
    type: string; IsFolder: boolean; name: string | null; mediaType: string; path: string | null; IsInMixedFolder: boolean;
  } | null }> };
}

export type NativeBook<Component extends BookComponent> = NativeBookCommon & NativeComponents[Component];

interface BookCaptureProof {
  label: string;
  record: Awaited<ReturnType<typeof recordOracle>>;
  observation: FileDescription;
  state?: FileDescription;
}

interface CaptureReport {
  schemaVersion: number;
  component: BookComponent;
  scope: string;
  inputSha256: string;
  captures: BookCaptureProof[];
  sourceBindings: Array<{ relativePath: string; source: FileDescription }>;
  componentEvidenceClosed: boolean;
  phaseAcceptance: boolean;
  releaseAcceptance: boolean;
  build?: { identitySha256: string; runtimeEntriesSha256: unknown; receipt: FileDescription };
  independentNativeCapturesAgree?: boolean;
  error?: { name: unknown; message: unknown; stack: unknown };
}

interface BookCapture<Component extends BookComponent> {
  native: NativeBook<Component>;
  output: string;
  report: CaptureReport;
}

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
export const fixtureRoot = new URL('./', import.meta.url);
export const profile: typeof import('./current-profile.json') = JSON.parse(await readFile(new URL('current-profile.json', fixtureRoot), 'utf8'));
export const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const pending = new Map<BookComponent, Promise<BookCapture<BookComponent>>>();

export async function bookInput<Component extends BookComponent>(kind: Component): Promise<BookInputs[Component]> {
  return JSON.parse(await readFile(new URL(profile.components[kind].input, fixtureRoot), 'utf8'));
}

function names(kind: BookComponent, input: unknown) {
  const rows = kind === 'lifecycle' ? [...fixtureRows(input, 'lookups'), ...fixtureRows(input, 'merges'), ...fixtureRows(input, 'refresh')]
    : kind === 'owned' ? fixtureRows(input) : fixtureRows(input, kind === 'dto' ? 'cases' : kind === 'order' ? 'contexts' : 'resolvers');
  return rows.map(row => fixtureString(row, 'name'));
}

function functional(kind: BookComponent, native: NativeBook<BookComponent>) {
  if ('observed' in native) return { exports: native.exports.map(row => row.Name),
    observed: native.observed.map(({ name, providers }) => ({ name, providers: providers.map(row => row.Name) })) };
  const rows = fixtureRows(native, 'results');
  if (kind === 'dto') return rows.map(({ name, wire }) => ({ name, wire }));
  if (kind === 'lifecycle') return rows.map(({ exception, ...row }) => ({ ...row, failed: Boolean(exception) }));
  if (kind === 'owned') return rows.map(row => ({ name: row.name, failed: Boolean(row.exception),
    extras: fixtureRows(row, 'calls').flatMap(call => {
      if (call.action !== 'refresh') return [];
      const { type, name, path, extraType } = fixtureObject(call, 'item');
      return extraType == null ? [] : [{ type, name, path, extraType }];
    }) }));
  return native.results;
}

export function captureBook<Component extends BookComponent>(kind: Component): Promise<BookCapture<Component>>;
export function captureBook(kind: BookComponent): Promise<BookCapture<BookComponent>> {
  assert.ok(Object.hasOwn(profile.components, kind));
  const existing = pending.get(kind);
  if (existing) return existing;
  const started = capture(kind);
  pending.set(kind, started);
  return started;
}

async function capture<Component extends BookComponent>(kind: Component): Promise<BookCapture<Component>> {
  const component = profile.components[kind];
  const inputFile = new URL(component.input, fixtureRoot), inputBytes = await readFile(inputFile), input: unknown = JSON.parse(inputBytes.toString('utf8'));
  const output = path.join(validationOutputRoot(), 'book-' + kind + '-current-' + randomUUID());
  assertValidationOutputChild(output); await mkdir(output);
  const report: CaptureReport = { schemaVersion: 1, component: kind, scope: component.scope, inputSha256: hash(inputBytes),
    captures: [], sourceBindings: [], componentEvidenceClosed: false, phaseAcceptance: false, releaseAcceptance: false };
  try {
    for (const entry of profile.inputs) {
      const actual = await describeFile(fileURLToPath(new URL(entry.filename, fixtureRoot)));
      assert.equal(actual.bytes, entry.bytes, entry.filename); assert.equal(actual.sha256, entry.sha256, entry.filename);
    }
    const build = await verifyNativeBuild();
    report.build = { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256,
      receipt: await describeFile(path.join(build.root, 'receipts/build-receipt.json')) };
    const sourceOffer: { files: Array<{ path: string; sha256: string }> } = JSON.parse(await readFile(path.join(build.root, 'source-offer/jellyfin-source-manifest.json'), 'utf8'));
    for (const relativePath of component.sourcePaths) {
      const pin = sourceOffer.files.find(entry => entry.path === relativePath);
      assert.ok(pin, 'The designated source offer must include ' + relativePath);
      const source = await describeFile(path.join(build.root, 'source', relativePath));
      assert.equal(source.sha256, pin.sha256, relativePath); report.sourceBindings.push({ relativePath, source });
    }
    let first: NativeBook<Component> | undefined;
    for (const label of ['native-first', 'native-repeat']) {
      const directory = path.join(output, label);
      const args = [fileURLToPath(inputFile), '{output}/native.json'];
      if (['owned', 'order', 'directory'].includes(kind)) args.push('{output}/state');
      const record = await recordOracle({ project: 'tests/metadata/fixtures/book-current/' + kind + '/Oracle.csproj', output: directory, args });
      const filename = path.join(directory, 'native.json'), bytes = await readFile(filename);
      const native: NativeBook<Component> = JSON.parse(bytes.toString('utf8'));
      const proof: BookCaptureProof = { label, record, observation: await describeFile(filename) };
      report.captures.push(proof);
      assert.equal(record.passed, true); assert.equal(record.build.status, 0); assert.equal(record.process?.status, 0);
      assert.equal(record.outputs.find(entry => entry.filename === filename)?.sha256, hash(bytes));
      assert.equal(native.actualExecution, true); assert.equal(native.inputSha256, hash(inputBytes));
      assert.deepEqual(fixtureRows(native, kind === 'order' ? 'observed' : 'results').map(row => row.name), names(kind, input));
      for (const assembly of native.assemblies) {
        const actual = await describeFile(path.join(build.runtime, assembly.name + '.dll'));
        assert.equal(actual.sha256, assembly.sha256, assembly.name);
      }
      for (const library of native.nativeLibraries ?? []) {
        const platforms: Partial<Record<NodeJS.Platform, string>> = { win32: 'win', linux: 'linux', darwin: 'osx' };
        const rid = requireFixture(platforms[process.platform], 'native book runtime platform') + '-' + process.arch;
        const actual = await describeFile(path.join(build.runtime, 'runtimes', rid, 'native', path.basename(library.path)));
        assert.equal(actual.sha256, library.sha256, library.name);
      }
      if (['owned', 'order', 'directory'].includes(kind)) proof.state = await describeFile(path.join(directory, 'state'));
      if (first) assert.deepEqual(functional(kind, native), functional(kind, first), 'Independent current Book ' + kind + ' observations');
      else first = native;
    }
    report.independentNativeCapturesAgree = true;
    await mkdir(path.join(output, 'candidate'));
    return { native: requireFixture(first, 'first native Book capture'), output, report };
  } catch (error) {
    report.error = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') }; throw error;
  } finally {
    await writeFile(path.join(output, 'capture-report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  }
}

export async function recordBookCandidate(kind: BookComponent, name: string, observation: object) {
  const { output } = await captureBook(kind);
  await writeFile(path.join(output, 'candidate', encodeURIComponent(name) + '.json'), JSON.stringify({ name, ...observation }, null, 2) + '\n', { flag: 'wx' });
}
