import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyNativeBuild } from '../../../../tools/validation/native-build-inputs.ts';
import { compileOracle } from '../../../../tools/validation/oracle.ts';
import { describeFile } from '../../../../tools/validation/inventory.ts';
import { validationOutputRoot, assertValidationOutputChild } from '../../../../tools/validation/paths.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
const root = new URL('./', import.meta.url);
const inputFile = new URL('input.json', root);
const inputBytes = await readFile(inputFile);
const input = JSON.parse(inputBytes.toString('utf8')) as typeof import('./input.json');
const profile: typeof import('./current-profile.json') = JSON.parse(await readFile(new URL('current-profile.json', root), 'utf8'));
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const functional = (native: { resource: unknown; inventory: unknown; filenameResults: unknown[]; extensionResults: unknown[] }) => ({ resource: native.resource, inventory: native.inventory,
  filenameResults: (native.filenameResults as Array<{ exception?: unknown }>).map(({ exception, ...row }) => ({ ...row, failed: Boolean(exception) })),
  extensionResults: (native.extensionResults as Array<{ exception?: unknown }>).map(({ exception, ...row }) => ({ ...row, failed: Boolean(exception) })) });

let pending;
export function captureCurrentNative() { return pending ??= capture(); }

async function capture() {
  const output = path.join(validationOutputRoot(), 'mime-types-current-' + randomUUID());
  assertValidationOutputChild(output);
  await mkdir(output);
  const initialReport = { schemaVersion: 1, inputSha256: hash(inputBytes), scope: profile.scope,
    captures: [] as Array<{ label: string; record: unknown; observation: Awaited<ReturnType<typeof describeFile>> }>, sourceBindings: [] as Array<{ relativePath: string; source: unknown }>, componentEvidenceClosed: false, phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & {
    build?: { identitySha256: string; runtimeEntriesSha256: unknown; receipt: Awaited<ReturnType<typeof describeFile>> };
    independentNativeCapturesAgree?: boolean;
    error?: { name: unknown; message: unknown; stack: unknown; };
  } = initialReport;
  try {
    for (const entry of profile.inputs) {
      const actual = await describeFile(fileURLToPath(new URL(entry.filename, root)));
      assert.equal(actual.bytes, entry.bytes, entry.filename);
      assert.equal(actual.sha256, entry.sha256, entry.filename);
    }
    const build = await verifyNativeBuild();
    report.build = { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256,
      receipt: await describeFile(path.join(build.root, 'receipts/build-receipt.json')) };
    const sources = JSON.parse(await readFile(path.join(build.root, 'source-offer/jellyfin-source-manifest.json'), 'utf8'));
    for (const relativePath of profile.sourcePaths) {
      const pinned = sources.files.find((entry: { path: string }) => entry.path === relativePath);
      assert.ok(pinned, 'The designated source offer must include ' + relativePath);
      const source = await describeFile(path.join(build.root, 'source', relativePath));
      assert.equal(source.sha256, pinned.sha256, relativePath);
      report.sourceBindings.push({ relativePath, source });
    }
    let first;
    const oracle = await compileOracle({ project: 'tests/http/fixtures/mime-types-current/Oracle.csproj', output: path.join(output, 'build') });
    for (const label of ['native-first', 'native-repeat']) {
      const directory = path.join(output, label);
      const record = await oracle.record({ output: directory,
        args: [fileURLToPath(inputFile), '{output}/native.json'] });
      const filename = path.join(directory, 'native.json'), bytes = await readFile(filename), native = JSON.parse(bytes.toString('utf8'));
      report.captures.push({ label, record, observation: await describeFile(filename) });
      assert.equal(record.passed, true);
      assert.equal(record.outputs.find(entry => entry.filename === filename)?.sha256, hash(bytes));
      assert.equal(native.actualExecution, true);
      assert.equal(native.inputSha256, hash(inputBytes));
      assert.deepEqual(native.inventory, input.inventory, 'Complete native extension and MIME coverage');
      assert.deepEqual(native.filenameResults.map(({ filename, explicitDefault, defaultValue }: { filename: unknown; explicitDefault: unknown; defaultValue: unknown }) => ({ filename, explicitDefault, defaultValue })), input.filenames);
      assert.deepEqual(native.extensionResults.map((row: { mimeType: unknown }) => row.mimeType), input.mimeTypes);
      for (const name of ['MediaBrowser.Model', 'Jellyfin.Extensions']) {
        const assembly = native.assemblies.find((entry: { name: string }) => entry.name === name);
        assert.ok(assembly, name);
        assert.equal(assembly.sha256, (await describeFile(path.join(build.runtime, name + '.dll'))).sha256, name);
      }
      if (first) assert.deepEqual(functional(native), functional(first), 'Independent native captures');
      else first = native;
    }
    report.independentNativeCapturesAgree = true;
    await mkdir(path.join(output, 'candidate'));
    return { native: first, output };
  } catch (error) {
    report.error = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') };
    throw error;
  } finally {
    await writeFile(path.join(output, 'capture-report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  }
}

export async function recordCandidate(name: string, observation: unknown) {
  const { output } = await captureCurrentNative();
  assert.match(name, /^[a-z-]+$/u);
  await writeFile(path.join(output, 'candidate', name + '.json'), JSON.stringify(observation, null, 2) + '\n', { flag: 'wx' });
}
