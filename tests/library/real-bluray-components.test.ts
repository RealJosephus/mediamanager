import { fixtureObject, requireFixture } from '../helpers/required-fixture.ts';
import { observationVariants } from '../helpers/observation-variants.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cp, link, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { LocalAdapter } from '../../plugins/local/adapter.js';
import { StorageRegistry, VirtualFileSystem } from '../../src/storage/index.js';
import { ProbeReadBridge } from '../../src/storage/probe-bridge.js';
import { probeRaw } from '../../src/storage/ffprobe.js';
import { normalizeProbe } from '../../src/storage/probe-normalizer.js';
import { readBlurayDiscInfo, verifyBlurayDiscInfo } from '../../src/storage/bluray-disc-info.js';
import { blurayMediaStreams, mergeBlurayProbe } from '../../src/storage/bluray-probe-info.js';
import { dateTicks } from '../../src/library/records.js';
import { parseLosslessJson } from '../../src/core/json.js';
import { blurayReferenceInputs } from '../../tools/validation/bluray-reference-inputs.ts';
import { compileOracle } from '../../tools/validation/oracle.ts';
import { describeFile, sha256 } from '../../tools/validation/inventory.ts';
import { validationExecutable, validationOutputRoot } from '../../tools/validation/paths.ts';
import { createPrivateFilterOutput, filterEvidenceJson } from '../../tools/compat/filter-reference-output.ts';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { functionalJson, probeValues } from './fixtures/real-dvd-current/scenario.mts';
import { prepareBlurayInput } from './fixtures/real-bluray-current/input.mts';
import type { BlurayComponentCapture, BlurayComponentObservation } from './fixtures/real-bluray-current/scenario.mts';
import { errorObservation } from '../helpers/error-observation.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
const original = process.env.MEDIAMANAGER_CI_BLURAY_REFERENCE === 'true';
const enabled = Boolean(process.env.MEDIAMANAGER_JELLYFIN_DLL);
const mediaLease = declareFileTestResource('native-media-5244', { enabled });
type ProjectedStream = ReturnType<typeof blurayMediaStreams>[number];

const streamFields = {
  Video: ['Type', 'Codec', 'Index', 'Width', 'Height', 'IsInterlaced', 'IsHearingImpaired', 'AverageFrameRate', 'RealFrameRate', 'BitRate'],
  Audio: ['Type', 'Codec', 'Index', 'Language', 'SampleRate', 'Channels', 'ChannelLayout', 'BitRate', 'IsInterlaced', 'IsHearingImpaired'],
  Subtitle: ['Type', 'Codec', 'Index', 'Language', 'IsInterlaced', 'IsHearingImpaired'],
} satisfies Record<ProjectedStream['Type'], (keyof ProjectedStream)[]>;
const streams = (values: ProjectedStream[]) => values.map(value => Object.fromEntries(streamFields[value.Type].map(key => {
  const field = value[key];
  return [key, typeof field === 'number' && (key === 'AverageFrameRate' || key === 'RealFrameRate')
    ? Math.fround(field) : field ?? null] as const;
})));

async function assertReceiptNeedsPayload(root: string, supply: Awaited<ReturnType<typeof prepareBlurayInput>>) {
  const refusal = path.join(root, 'receipt-only'), falseRoot = path.join(refusal, 'mediamanager-bluray-reference');
  await mkdir(falseRoot, { recursive: true }); await cp(observationVariants(supply).evidence!, path.join(falseRoot, 'evidence'), { recursive: true });
  await mkdir(path.join(falseRoot, 'media')); await mkdir(path.join(falseRoot, 'work'));
  const falseReceipt = { ...supply.receipt, mediaRoot: path.join(falseRoot, 'media'), discRoot: path.join(falseRoot, 'media'),
    bdmvRoot: path.join(falseRoot, 'media', 'BDMV'), originalIso: path.join(falseRoot, 'work', path.basename(supply.receipt.originalIso!)) };
  await link(supply.receipt.originalIso!, falseReceipt.originalIso);
  await writeFile(path.join(falseRoot, 'evidence/receipt.json'), JSON.stringify(falseReceipt) + '\n');
  await assert.rejects(blurayReferenceInputs({ ...process.env, RUNNER_TEMP: refusal,
    MEDIAMANAGER_TEST_BLURAY_REFERENCE: path.join(falseRoot, 'evidence/receipt.json') }),
  (error: { actual: { length: unknown } }) => Array.isArray(error.actual) && fixtureValue(error, "actual", "length") === 0 && fixtureValue(error, "expected", "length") === supply.manifest.length);
}

const label = original ? 'complete original Sintel BDMV' : 'the compact BDMV fixture';
test(`${label} matches the actual Native BDInfo/MediaEncoder through an independent read-only Node VFS`, {
  skip: !enabled, timeout: 900000,
}, async t => mediaLease.run(async () => {
  const fixture = original ? 'real-bluray-components' : 'compact-bluray-components';
  const destination = path.join(validationOutputRoot(), fixture + '-' + randomUUID());
  const output = await createPrivateFilterOutput(destination); await mkdir(output.root);
  const root = await realpath(output.root), report = { scope: original ? 'complete-original-sintel-components' : 'compact-bdmv-components',
    actualScan: false, databaseExchange: false, completeLibraryVerified: false, fullInstanceVerified: false,
    productionScaleVerified: false, phaseAcceptance: false, releaseAcceptance: false, components: [] as BlurayComponentObservation[], nodeProbes: [] as Array<{ file: string; result: { raw: undefined | null | import('../../src/storage/probe-contracts.js').RawProbeData ; result?: undefined | import('../../src/storage/ffprobe.js').ProbeResult; } }>, cleanup: {} as { bridgeClosed?: boolean; storageOwnerClosed?: boolean; errors?: unknown[] } };
  let registry: InstanceType<typeof StorageRegistry> | undefined, bridge: InstanceType<typeof ProbeReadBridge> | undefined, failed = false, failure;
  try {
    const supply = await prepareBlurayInput({ root, signal: t.signal, original });
    (report as Record<string, unknown>)[original ? 'original' : 'input'] = { receipt: supply.receipt, manifest: supply.manifest };
    if (original) {
      await assertReceiptNeedsPayload(root, supply);
      (report as typeof report & { receiptWithoutOriginalPayloadRejected: boolean }).receiptWithoutOriginalPayloadRejected = true;
    }
    const input = { files: supply.manifest.filter((member) => member.kind === 'file').map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
      ...(original ? { originalIsoSha256: fixtureValue(supply.receipt, "download", "sha256") } : {}), ffprobe: validationExecutable('ffprobe') };
    const bytes = Buffer.from(JSON.stringify(input, null, 2) + '\n'), filename = path.join(root, 'input.json');
    await writeFile(filename, bytes, { flag: 'wx' });
    (report as typeof report & { componentInput: { bytes: number; sha256: string; base64: string; } }).componentInput = { bytes: bytes.length, sha256: sha256(bytes), base64: bytes.toString('base64') };
    const oracle = await compileOracle({ project: 'tests/library/fixtures/real-bluray-current/Oracle.csproj', output: path.join(root, 'build') });
    for (const label of ['native', 'native-repeat']) {
      const nativeRoot = path.join(root, label);
      const receipt = await oracle.record({ output: nativeRoot,
        args: [filename, supply.mediaRoot, validationExecutable('ffmpeg'), '{output}'] });
      const raw = await readFile(path.join(nativeRoot, 'native.json'));
      const observation: BlurayComponentObservation = { label, receipt,
        raw: { bytes: raw.length, sha256: sha256(raw), base64: raw.toString('base64') } };
      report.components.push(observation);
      const capture = fixtureObject(parseLosslessJson(raw.toString('utf8'))) as Record<string, unknown> & BlurayComponentCapture;
      observation.capture = capture;
      assert.equal(receipt.passed, true); assert.equal(capture.inputSha256, sha256(bytes));
      assert.equal(receipt.outputs.find(file => path.basename(file.filename) === 'native.json')!.sha256, sha256(raw));
      for (const key of ['actualManagedFileSystem', 'actualMediaEncoder', 'actualFfprobe', 'actualNativeBdInfo']) assert.equal(capture![key], true);
      assert.equal(capture.proxy.closed, true);
      assert.deepEqual(functionalJson(capture.sourceFiles), input.files);
      for (const assembly of capture.assemblies) assert.equal((await describeFile(assembly.filename)).sha256, assembly.sha256);
      for (const probe of capture.probes) assert.ok(capture.proxy.requests.some((request) => request.Method === 'GET' && request.file === probe.file));
    }
    const native = requireFixture(report.components[0].capture, 'native Blu-ray components');
    const repeat = requireFixture(report.components[1].capture, 'repeated native Blu-ray components');
    assert.deepEqual(functionalJson(repeat.plan), functionalJson(native.plan));
    assert.deepEqual(streams(repeat.actualDiscInfo.MediaStreams), streams(native.actualDiscInfo.MediaStreams));
    const virtualDisc = '/disc';
    registry = new StorageRegistry(); registry.registerType('bluray', configuration => LocalAdapter.open(configuration));
    await registry.createInstance('bluray', 'bluray', { root: supply.mediaRoot, writable: false });
    const vfs = new VirtualFileSystem(registry); vfs.mount({ path: virtualDisc, instanceId: 'bluray', capabilities: {} });
    assert.equal(vfs.capabilities(virtualDisc).create, false);
    bridge = new ProbeReadBridge(vfs);
    const plan = await readBlurayDiscInfo(vfs, virtualDisc, { signal: t.signal });
    (report as typeof report & { nodePlan: null | import('../../src/storage/bluray-disc-info.js').BlurayDiscInfo }).nodePlan = plan;
    const relative = (value: string) => value.slice(virtualDisc.length + 1);
    const projected = { playlistName: plan!.playlistName, runTimeTicks: plan!.runTimeTicks, chapters: plan!.chapters,
      files: plan!.files.map(file => ({ virtualPath: relative(file.virtualPath), timeIn: file.timeIn,
        timeOut: file.timeOut, relativeTimeIn: file.relativeTimeIn })) };
    assert.deepEqual(functionalJson(projected), functionalJson(native.plan));
    assert.deepEqual(plan!.files.map(file => relative(file.virtualPath)), fixtureValue(native, "selections", 0, "files"));
    for (const selected of plan!.files) {
      const result = await probeRaw(bridge, selected.virtualPath, { executable: validationExecutable('ffprobe'), extractChapters: true, signal: t.signal });
      const expected = (fixtureValue(native, "probes") as Array<Record<string, unknown>>).find((probe: Record<string, unknown>) => probe.file === relative(selected.virtualPath)); assert.ok(expected);
      assert.deepEqual(probeValues(normalizeProbe(result!.raw, { path: path.join(supply.mediaRoot, ...(fixtureValue(expected, "file") as string).split('/')), isAudio: false })), probeValues((expected.information as ReturnType<typeof import('../../src/storage/probe-normalizer.js').normalizeProbe>)));
      report.nodeProbes.push({ file: (expected.file as string), result: requireFixture(result, "result") });
    }
    const reference = await probeRaw(bridge, plan!.referenceFile.virtualPath, { executable: validationExecutable('ffprobe'), signal: t.signal });
    const completed = blurayMediaStreams(plan!, reference!.raw); (report as typeof report & { nodeCompletedStreams: unknown }).nodeCompletedStreams = completed; (report as typeof report & { referenceProbe: undefined | import('../../src/storage/ffprobe.js').ProbeResult }).referenceProbe = reference;
    assert.deepEqual(streams(completed), streams(native.actualDiscInfo.MediaStreams));
    const firstProbe = report.nodeProbes.find(probe => probe.file === relative(plan!.files[0].virtualPath)); assert.ok(firstProbe);
    const merged = mergeBlurayProbe(plan!, normalizeProbe(firstProbe.result.raw, {
      path: path.join(supply.mediaRoot, ...firstProbe.file.split('/')), isAudio: false }), reference!.raw);
    (report as typeof report & { nodeMergedChapters: unknown }).nodeMergedChapters = merged.Chapters;
    const chapters = (values: Array<{ StartPositionTicks: bigint; ImageDateModified: string; ImagePath?: unknown; Name?: unknown }>) => values.map((chapter) => ({ StartPositionTicks: String(chapter.StartPositionTicks),
      ImageDateModifiedTicks: dateTicks(chapter.ImageDateModified).toString(),
      ImagePath: chapter.ImagePath ?? null, Name: chapter.Name ?? null }));
    assert.deepEqual(chapters(merged.Chapters), chapters((fixtureValue(native, "chapterDefaults") as Parameters<typeof chapters>[0])));
    await verifyBlurayDiscInfo(vfs, plan!, { signal: t.signal });
    await supply.verifyInputs();
    Object.assign(report, { [original ? 'originalInputsUnchanged' : 'inputsUnchanged']: true });
    t.signal.throwIfAborted();
  } catch (error) { failed = true; failure = error; (report as typeof report & { error: unknown }).error = errorObservation(error); }
  finally {
    const failures = [];
    try { await bridge?.close(); report.cleanup.bridgeClosed = true; } catch (error) { failures.push(error); }
    try { await registry?.close(); report.cleanup.storageOwnerClosed = true; } catch (error) { failures.push(error); }
    if (t.signal.aborted && !failed) {
      failed = true; failure = t.signal.reason; (report as typeof report & { error: unknown }).error = errorObservation(failure);
    }
    report.cleanup.errors = failures.map(error => errorObservation(error));
    if (failures.length) {
      const reasons = failed ? [failure, ...failures] : failures;
      failure = reasons.length === 1 ? reasons[0] : new AggregateError(reasons,
        'Blu-ray component validation and cleanup failed', { cause: reasons[0] });
      failed = true;
    }
    (report as typeof report & { passed: boolean }).passed = !failed;
    await writeFile(path.join(root, 'report.json'), filterEvidenceJson(report));
    if (report.cleanup.bridgeClosed && report.cleanup.storageOwnerClosed) await output.publishAndClose();
    else {
      await mkdir(destination);
      await writeFile(path.join(destination, 'report.json'), filterEvidenceJson({ ...report, privateRootRetained: true }));
    }
  }
  if (failed) {
    if (failure === null || !['object', 'function'].includes(typeof failure)) throw failure;
    throw output.publicError(failure);
  }
}, { signal: t.signal }));
