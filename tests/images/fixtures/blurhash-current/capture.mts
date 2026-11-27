import assert from 'node:assert/strict';
import { createHash, randomUUID, type BinaryLike } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyNativeBuild } from '../../../../tools/validation/native-build-inputs.ts';
import { compileOracle } from '../../../../tools/validation/oracle.ts';
import { describeFile, type FileDescription } from '../../../../tools/validation/file-inputs.ts';
import type { ImageSize } from '../../../../src/images/options.js';
import { failureProperty } from '../../../../src/core/operation-failure.js';
import { requireFixture } from '../../../helpers/required-fixture.ts';
import { validationOutputRoot, assertValidationOutputChild } from '../../../../tools/validation/paths.ts';

interface Pixels extends ImageSize {
  path: string;
  bytes: number;
  sha256: string;
}

export interface NativeBlurhashSample {
  name: string;
  inputSha256: string;
  original: ImageSize;
  decoded: Pixels;
  scaled: Pixels;
  scale: number;
  components: { xc: number; yc: number };
  direct: string;
  core: string;
}

interface NativeBlurhashReport {
  actualExecution: boolean;
  inputSha256: string;
  results: NativeBlurhashSample[];
  assemblies: Array<{ name: string; sha256: string }>;
  nativeLibrary: { filename: string; sha256: string };
}

interface CaptureProof {
  label: string;
  record: Awaited<ReturnType<Awaited<ReturnType<typeof compileOracle>>['record']>>;
  observation: FileDescription;
  pixels: FileDescription[];
}

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
const root = new URL('./', import.meta.url);
const inputFile = new URL('input.json', root);
const inputBytes = await readFile(inputFile);
export const input: typeof import('./input.json') = JSON.parse(inputBytes.toString('utf8'));
const profile: typeof import('./current-profile.json') = JSON.parse(await readFile(new URL('current-profile.json', root), 'utf8'));
export const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
export const assetBytes = (sample: { filename: string }) => readFile(new URL(sample.filename, root));
const functional = (native: NativeBlurhashReport) => native.results.map(sample => ({ name: sample.name, inputSha256: sample.inputSha256,
  original: sample.original, direct: sample.direct }));

let pending: ReturnType<typeof capture> | undefined;
export function captureCurrentNative() { return pending ??= capture(); }

async function capture() {
  const output = path.join(validationOutputRoot(), 'blurhash-current-' + randomUUID());
  assertValidationOutputChild(output);
  await mkdir(output);
  const report: {
    schemaVersion: number; inputSha256: string; scope: string;
    captures: CaptureProof[]; sourceBindings: Array<{ relativePath: string; source: FileDescription }>;
    componentEvidenceClosed: boolean; phaseAcceptance: boolean; releaseAcceptance: boolean;
    build?: { identitySha256: string; runtimeEntriesSha256: unknown; receipt: FileDescription };
    error?: { name: unknown; message: unknown; stack: unknown };
    independentNativeCapturesAgree?: boolean;
  } = { schemaVersion: 1, inputSha256: hash(inputBytes), scope: profile.scope,
    captures: [], sourceBindings: [], componentEvidenceClosed: false, phaseAcceptance: false, releaseAcceptance: false };
  try {
    for (const entry of profile.inputs) {
      const actual = await describeFile(fileURLToPath(new URL(entry.filename, root)));
      assert.equal(actual.bytes, entry.bytes, entry.filename);
      assert.equal(actual.sha256, entry.sha256, entry.filename);
    }
    const build = await verifyNativeBuild();
    report.build = { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256,
      receipt: await describeFile(path.join(build.root, 'receipts/build-receipt.json')) };
    const sources: { files: Array<{ path: string; sha256: string }> } = JSON.parse(await readFile(path.join(build.root, 'source-offer/jellyfin-source-manifest.json'), 'utf8'));
    for (const relativePath of profile.sourcePaths) {
      const pinned = sources.files.find(entry => entry.path === relativePath);
      assert.ok(pinned, 'The designated source offer must include ' + relativePath);
      const source = await describeFile(path.join(build.root, 'source', relativePath));
      assert.equal(source.sha256, pinned.sha256, relativePath);
      report.sourceBindings.push({ relativePath, source });
    }
    let first: NativeBlurhashReport | undefined;
    const oracle = await compileOracle({ project: 'tests/images/fixtures/blurhash-current/Oracle.csproj', output: path.join(output, 'build') });
    for (const label of ['native-first', 'native-repeat']) {
      const directory = path.join(output, label);
      const record = await oracle.record({ output: directory,
        args: [fileURLToPath(inputFile), '{output}/pixels', '{output}/native.json'] });
      const filename = path.join(directory, 'native.json'), bytes = await readFile(filename);
      const native: NativeBlurhashReport = JSON.parse(bytes.toString('utf8'));
      const capture: CaptureProof = { label, record, observation: await describeFile(filename), pixels: [] };
      report.captures.push(capture);
      assert.equal(record.passed, true);
      assert.equal(record.outputs.find(entry => entry.filename === filename)?.sha256, hash(bytes));
      assert.equal(native.actualExecution, true); assert.equal(native.inputSha256, hash(inputBytes));
      assert.deepEqual(native.results.map(sample => sample.name), input.images.map(sample => sample.name));
      for (const [index, sample] of native.results.entries()) {
        assert.equal(sample.inputSha256, input.images[index].sha256, sample.name);
        for (const kind of ['decoded', 'scaled'] as const) {
          const pixels = await describeFile(sample[kind].path);
          assert.equal(pixels.sha256, sample[kind].sha256, sample.name + ': ' + kind);
          assert.equal(pixels.bytes, sample[kind].Width * sample[kind].Height * 4);
          capture.pixels.push(pixels);
        }
      }
      for (const assembly of native.assemblies) {
        assert.equal(assembly.sha256, (await describeFile(path.join(build.runtime, assembly.name + '.dll'))).sha256, assembly.name);
      }
      const rid = process.platform === 'win32' ? 'win-x64' : process.platform === 'darwin' ? 'osx' : 'linux-x64';
      const library = path.join(build.runtime, 'runtimes', rid, 'native', path.basename(native.nativeLibrary.filename));
      assert.equal(native.nativeLibrary.sha256, (await describeFile(library)).sha256);
      if (first) assert.deepEqual(functional(native), functional(first), 'Independent native captures');
      else first = native;
    }
    report.independentNativeCapturesAgree = true;
    await mkdir(path.join(output, 'candidate'));
    return { native: requireFixture(first, 'first native BlurHash capture'), output };
  } catch (error) {
    report.error = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') };
    throw error;
  } finally {
    await writeFile(path.join(output, 'capture-report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  }
}

export async function recordCandidate(name: string, observation: unknown, pixels?: Uint8Array) {
  const { output } = await captureCurrentNative();
  assert.match(name, /^[a-z0-9.-]+$/u);
  if (pixels) await writeFile(path.join(output, 'candidate', name + '.rgba'), pixels, { flag: 'wx' });
  await writeFile(path.join(output, 'candidate', name + '.json'), JSON.stringify(observation, null, 2) + '\n', { flag: 'wx' });
}
