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

interface DecodeObservation extends ImageSize {
  name: string;
  scale: number;
  pixelPath: string | null;
  bytes: number | null;
  sha256: string | null;
}

interface NativeJpegSample {
  name: string;
  inputSha256: string;
  original: ImageSize;
  hashDimensions: ImageSize;
  components: { xc: number; yc: number };
  sourceUnchanged: boolean;
  sourceUnlocked: boolean;
  direct: string | null;
  decoded: DecodeObservation[];
  hashes: Array<{ name: string; dimensions: ImageSize; value: string | null; error: unknown }>;
}

interface NativeJpegReport {
  actualSkiaJpegCodec: boolean;
  actualBlurHashSharp: boolean;
  actualImageProcessor: boolean;
  inputSha256: string;
  results: NativeJpegSample[];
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
const root = new URL('./', import.meta.url), inputFile = new URL('input.json', root);
const inputBytes = await readFile(inputFile);
export const input: typeof import('./input.json') = JSON.parse(inputBytes.toString('utf8'));
const profile: typeof import('./current-profile.json') = JSON.parse(await readFile(new URL('current-profile.json', root), 'utf8'));
export const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
export const assetBytes = (sample: { filename: string }) => readFile(new URL(sample.filename, root));
const functional = (native: NativeJpegReport) => native.results.map(sample => ({ name: sample.name, inputSha256: sample.inputSha256,
  original: sample.original, sourceUnchanged: sample.sourceUnchanged, sourceUnlocked: sample.sourceUnlocked,
  hashes: sample.hashes.map(row => ({ name: row.name, dimensions: row.dimensions, value: row.value, failed: row.error != null })) }));

let pending: ReturnType<typeof capture> | undefined;
export function captureCurrentNative() { return pending ??= capture(); }

async function capture() {
  const output = path.join(validationOutputRoot(), 'jpeg-boundaries-current-' + randomUUID());
  assertValidationOutputChild(output);
  await mkdir(output);
  const report: {
    schemaVersion: number; identity: string; inputSha256: string; scope: string;
    captures: CaptureProof[]; sourceBindings: Array<{ relativePath: string; source: FileDescription }>;
    componentEvidenceClosed: boolean; phaseAcceptance: boolean; releaseAcceptance: boolean;
    build?: { identitySha256: string; runtimeEntriesSha256: unknown; receipt: FileDescription };
    error?: { name: unknown; message: unknown; stack: unknown };
    independentNativeCapturesAgree?: boolean;
  } = { schemaVersion: 1, identity: input.identity, inputSha256: hash(inputBytes), scope: profile.scope,
    captures: [], sourceBindings: [], componentEvidenceClosed: false, phaseAcceptance: false, releaseAcceptance: false };
  try {
    for (const entry of profile.inputs) {
      const actual = await describeFile(fileURLToPath(new URL(entry.filename, root)));
      assert.equal(actual.bytes, entry.bytes, entry.filename); assert.equal(actual.sha256, entry.sha256, entry.filename);
    }
    const inputSources: typeof import('./asset-sources.json') = JSON.parse(await readFile(new URL('asset-sources.json', root), 'utf8'));
    const scaleSources: typeof import('./scale-source/asset-sources.json') =
      JSON.parse(await readFile(new URL('scale-source/asset-sources.json', root), 'utf8'));
    const scaleDeclaration: typeof import('./scale-source/input-declaration.json') =
      JSON.parse(await readFile(new URL('scale-source/input-declaration.json', root), 'utf8'));

    const verify = async (directory: URL, entry: { filename: string; bytes: number; sha256: string }) => {
      const bytes = await readFile(new URL(entry.filename, directory));
      assert.equal(bytes.length, entry.bytes, entry.filename);
      assert.equal(hash(bytes), entry.sha256, entry.filename);
    };
    assert.equal(inputSources.schemaVersion, 1);
    assert.equal(scaleSources.schemaVersion, 1);
    assert.equal(scaleSources.identity, scaleDeclaration.identity);
    assert.deepEqual(inputSources.sourceInputs.map(entry => entry.role), ['libjpeg-turbo', 'skcms', 'neutral-pixel-pattern-producer']);
    for (const entry of inputSources.sourceInputs) await verify(root, entry);
    for (const entry of inputSources.assets) await verify(new URL('assets/', root), entry);
    assert.deepEqual(scaleSources.assets.map(row => row.name), scaleDeclaration.images.map(row => row.name));
    const scaleRoot = new URL('scale-source/', root);
    for (const entry of [...scaleSources.sourceInputs, ...scaleSources.licenses]) await verify(scaleRoot, entry);
    for (const entry of scaleSources.assets) {
      await verify(scaleRoot, entry);
      const sample = requireFixture(input.images.find(row => row.name === entry.name), entry.name);
      assert.equal(sample.filename, 'scale-source/' + entry.filename);
      assert.deepEqual(sample.sourceDimensions, { Width: entry.header.width, Height: entry.header.height });
    }
    const aliases: typeof import('./alias-source.json') = JSON.parse(await readFile(new URL('alias-source.json', root), 'utf8'));
    for (const entry of aliases.aliases) {
      const bytes = await readFile(new URL(entry.filename, root)), original = await readFile(new URL(entry.source, root));
      assert.deepEqual(bytes, original, entry.filename + ': identical original bytes');
      assert.equal(bytes.length, entry.bytes); assert.equal(hash(bytes), entry.sha256);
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
    let first: NativeJpegReport | undefined;
    const oracle = await compileOracle({ project: 'tests/images/fixtures/jpeg-boundaries-current/Oracle.csproj', output: path.join(output, 'build') });
    for (const label of ['native-first', 'native-repeat']) {
      const directory = path.join(output, label);
      const record = await oracle.record({ output: directory,
        args: [fileURLToPath(inputFile), '{output}/pixels', '{output}/native.json'] });
      const filename = path.join(directory, 'native.json'), bytes = await readFile(filename);
      const native: NativeJpegReport = JSON.parse(bytes.toString('utf8'));
      const capture: CaptureProof = { label, record, observation: await describeFile(filename), pixels: [] };
      report.captures.push(capture);
      assert.equal(record.passed, true); assert.equal(record.outputs.find(entry => entry.filename === filename)?.sha256, hash(bytes));
      assert.equal(native.actualSkiaJpegCodec, true); assert.equal(native.actualBlurHashSharp, true); assert.equal(native.actualImageProcessor, true);
      assert.equal(native.inputSha256, hash(inputBytes));
      assert.deepEqual(native.results.map(sample => sample.name), input.images.map(sample => sample.name));
      for (const [index, sample] of native.results.entries()) {
        assert.equal(sample.inputSha256, hash(await assetBytes(input.images[index])), sample.name);
        assert.equal(sample.sourceUnchanged, true, sample.name); assert.equal(sample.sourceUnlocked, true, sample.name);
        if (input.images[index].sourceDimensions) assert.deepEqual(sample.original, input.images[index].sourceDimensions, sample.name);
        const requests = ['full', 'max128', ...(input.images[index].thresholds ? input.thresholdScales.map(row => row.name) : [])];
        assert.deepEqual(sample.decoded.map(row => row.name), requests, sample.name);
        const dimensions = input.images[index].hashDimensions ?? sample.original;
        assert.deepEqual(sample.hashDimensions, dimensions, sample.name + ': public caller dimensions');
        const hashRequests = [{ name: 'original', ...dimensions }, ...(input.images[index].thresholds ? input.cachedDimensions : [])];
        assert.deepEqual(sample.hashes.map(row => ({ name: row.name, ...row.dimensions })), hashRequests, sample.name);
        for (const row of sample.decoded) if (row.pixelPath != null) {
          const descriptor = await describeFile(row.pixelPath);
          assert.equal(descriptor.sha256, row.sha256, sample.name + ': ' + row.name);
          assert.equal(descriptor.bytes, row.bytes); assert.equal(row.bytes, row.Width * row.Height * 4);
          capture.pixels.push(descriptor);
        }
      }
      for (const assembly of native.assemblies)
        assert.equal(assembly.sha256, (await describeFile(path.join(build.runtime, assembly.name + '.dll'))).sha256, assembly.name);
      const rid = process.platform === 'win32' ? 'win-x64' : process.platform === 'darwin' ? 'osx' : 'linux-x64';
      const library = path.join(build.runtime, 'runtimes', rid, 'native', path.basename(native.nativeLibrary.filename));
      assert.equal(native.nativeLibrary.sha256, (await describeFile(library)).sha256);
      if (first) assert.deepEqual(functional(native), functional(first), 'Independent native observations');
      else first = native;
    }
    report.independentNativeCapturesAgree = true;
    await mkdir(path.join(output, 'candidate'));
    return { native: requireFixture(first, 'first native JPEG capture'), output };
  } catch (error) {
    report.error = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') }; throw error;
  } finally {
    await writeFile(path.join(output, 'capture-report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  }
}

export async function recordCandidate(name: string, observation: object, pixels?: Uint8Array) {
  const { output } = await captureCurrentNative(), basename = encodeURIComponent(name);
  if (pixels) await writeFile(path.join(output, 'candidate', basename + '.rgba'), pixels, { flag: 'wx' });
  await writeFile(path.join(output, 'candidate', basename + '.json'), JSON.stringify({ name, ...observation }, null, 2) + '\n', { flag: 'wx' });
}
