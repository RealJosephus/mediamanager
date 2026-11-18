import assert from 'node:assert/strict';
import { createHash, randomUUID, type BinaryLike } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyNativeBuild } from '../../../../tools/validation/native-build-inputs.ts';
import { compileOracle } from '../../../../tools/validation/oracle.ts';
import { describeFile, type FileDescription } from '../../../../tools/validation/file-inputs.ts';
import { failureProperty } from '../../../../src/core/operation-failure.js';
import { requireFixture } from '../../../helpers/required-fixture.ts';
import { validationOutputRoot, assertValidationOutputChild } from '../../../../tools/validation/paths.ts';

interface ResolverItem {
  Id: string; derivedId: string; type: string; Name: string; Path: string; IsFolder: boolean; videoType: string | null;
}
interface ResolverCase {
  Name: string; caseRoot: string; programDataPath: string; mediaRoot: string;
  parentId: string; parentType: string; parentPath: string; parentIsPhysicalRoot: boolean; parentIsRoot: boolean;
  items: ResolverItem[]; exception: string | null;
  trace: Array<{ action: string; detail: Record<string, unknown> }>;
}
interface NativeResolverCapture {
  actualExecution: boolean; inputSha256: string;
  results: ResolverCase[];
  assemblies: Array<{ name: string; sha256: string; path: string }>;
  sqlite: { actualResolverUsed: boolean; rid: string; filename: string; sha256: string };
}
type OracleRecord = Awaited<ReturnType<Awaited<ReturnType<typeof compileOracle>>['record']>>;
interface ResolverReport {
  schemaVersion: number; inputSha256: string; scope: string;
  captures: Array<{ label: string; record: OracleRecord; observation: FileDescription }>;
  sourceBindings: Array<{ relativePath: string; source: FileDescription }>;
  componentEvidenceClosed: boolean; phaseAcceptance: boolean; releaseAcceptance: boolean;
  independentNativeCapturesAgree?: boolean;
  build?: { identitySha256: string; runtimeEntriesSha256: unknown; receipt: FileDescription };
  error?: { name: unknown; message: unknown; stack: unknown };
}

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
const root = new URL('./', import.meta.url);
const inputFile = new URL('input.json', root);
const inputBytes = await readFile(inputFile);
export const input: typeof import('./input.json') = JSON.parse(inputBytes.toString('utf8'));
const profile: typeof import('./current-profile.json') = JSON.parse(await readFile(new URL('current-profile.json', root), 'utf8'));
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const idKey = (value: string) => value.replaceAll('-', '').toLowerCase();

function functional(native: NativeResolverCapture) {
  return native.results.map(sample => {
    const project = (value: unknown): unknown => typeof value === 'string' ? value.replaceAll(sample.caseRoot, '$CASE')
      .replaceAll(sample.caseRoot.replaceAll('\\', '/'), '$CASE').replaceAll('\\', '/')
      : Array.isArray(value) ? value.map(project) : value && typeof value === 'object'
        ? Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, project(entry)])) : value;
    return project({ name: sample.Name, parentType: sample.parentType, parentPath: sample.parentPath,
      parentIsPhysicalRoot: sample.parentIsPhysicalRoot, parentIsRoot: sample.parentIsRoot, failed: Boolean(sample.exception),
      items: sample.items.map(({ Id, derivedId, ...item }) => item),
      faults: sample.trace.filter(event => event.action === 'injected-fault').map(event => ({
        kind: event.detail.kind, path: event.detail.path, occurrence: event.detail.occurrence
      })) });
  });
}

let pending: ReturnType<typeof capture> | undefined;
export function captureCurrentNative() { return pending ??= capture(); }

async function capture() {
  const output = path.join(validationOutputRoot(), 'resolver-io-current-' + randomUUID());
  assertValidationOutputChild(output); await mkdir(output);
  const report: ResolverReport = { schemaVersion: 1, inputSha256: hash(inputBytes), scope: profile.scope,
    captures: [], sourceBindings: [], componentEvidenceClosed: false, phaseAcceptance: false, releaseAcceptance: false };
  try {
    for (const entry of profile.inputs) {
      const actual = await describeFile(fileURLToPath(new URL(entry.filename, root)));
      assert.equal(actual.bytes, entry.bytes, entry.filename); assert.equal(actual.sha256, entry.sha256, entry.filename);
    }
    const build = await verifyNativeBuild();
    report.build = { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256,
      receipt: await describeFile(path.join(build.root, 'receipts/build-receipt.json')) };
    const sources: { files: Array<{ path: string; sha256: string }> } = JSON.parse(await readFile(path.join(build.root, 'source-offer/jellyfin-source-manifest.json'), 'utf8'));
    for (const relativePath of profile.sourcePaths) {
      const pinned = sources.files.find(entry => entry.path === relativePath);
      assert.ok(pinned, 'The designated source offer must include ' + relativePath);
      const source = await describeFile(path.join(build.root, 'source', relativePath));
      assert.equal(source.sha256, pinned.sha256, relativePath); report.sourceBindings.push({ relativePath, source });
    }
    let first: NativeResolverCapture | undefined;
    const oracle = await compileOracle({ project: 'tests/library/fixtures/resolver-io-current/Oracle.csproj',
      output: path.join(output, 'native-build') });
    for (const label of ['native-first', 'native-repeat']) {
      const directory = path.join(output, label);
      const record = await oracle.record({ output: directory,
        args: [fileURLToPath(inputFile), '{output}/native.json', '{output}/cases'] });
      const filename = path.join(directory, 'native.json'), bytes = await readFile(filename), native: NativeResolverCapture = JSON.parse(bytes.toString('utf8'));
      report.captures.push({ label, record, observation: await describeFile(filename) });
      assert.equal(record.passed, true);
      assert.equal(record.outputs.find(entry => entry.filename === filename)?.sha256, hash(bytes));
      assert.equal(native.actualExecution, true); assert.equal(native.inputSha256, hash(inputBytes));
      assert.deepEqual(native.results.map(sample => sample.Name), input.map(sample => sample.Name));
      for (const sample of native.results) {
        assert.equal(new Set(sample.items.map(item => idKey(item.Id))).size, sample.items.length);
        for (const item of sample.items) assert.equal(idKey(item.Id), idKey(item.derivedId), item.Path + ': actual native path/type identity');
      }
      for (const assembly of native.assemblies) {
        const runtime = build.manifest.files.find(entry => entry.path === assembly.name + '.dll');
        const relative = path.relative(build.sdkRoot, assembly.path).replaceAll('\\', '/');
        const sdk = build.sdkAfter.files.find(entry => entry.path === relative);
        const expected = assembly.name === 'Oracle' ? record.oracleAssembly : runtime ?? sdk;
        assert.ok(expected, 'The actual loaded assembly is bound to this run: ' + assembly.name);
        assert.equal(assembly.sha256, expected.sha256, assembly.name);
        assert.equal((await describeFile(assembly.path)).sha256, expected.sha256, assembly.name);
      }
      assert.equal(native.sqlite.actualResolverUsed, true);
      const sqlite = build.manifest.files.find(entry => entry.path === 'runtimes/' + native.sqlite.rid + '/native/' + path.basename(native.sqlite.filename));
      assert.ok(sqlite, 'SQLite must belong to the exact supplied platform runtime');
      assert.equal(native.sqlite.sha256, sqlite.sha256);
      if (first) assert.deepEqual(functional(native), functional(first), 'Independent native captures');
      else first = native;
    }
    report.independentNativeCapturesAgree = true; await mkdir(path.join(output, 'candidate'));
    return { native: requireFixture(first, 'first native resolver observation'), output };
  } catch (error) {
    report.error = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') }; throw error;
  } finally {
    await writeFile(path.join(output, 'capture-report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  }
}

export async function recordCandidate(name: string, observation: object) {
  const { output } = await captureCurrentNative();
  assert.match(name, /^[a-z-]+$/u);
  await writeFile(path.join(output, 'candidate', name + '.json'), JSON.stringify(observation, null, 2) + '\n', { flag: 'wx' });
}
