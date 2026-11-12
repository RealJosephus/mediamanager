import { fixtureField, fixtureValue, requireFixture } from '../../../helpers/required-fixture.ts';

import { failureProperty } from '../../../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as sync from 'node:fs';
import path from 'node:path';
import { NamedConfigurationStore } from '../../../../src/core/named-configuration-store.js';
import { defaultConfiguration, parseConfigurationXml } from '../../../../src/core/configuration-xml.js';
import { namedError, namedExpand, namedFailurePayload } from '../../../core/named-configuration-current.ts';

export const disk = (filename: string) => {
  let bytes: Buffer<ArrayBuffer> | null = null, directory = false, value: null | import('../../../../src/core/configuration-contract.js').ConfigurationValues = null, error = null;
  try { directory = sync.statSync(filename).isDirectory(); if (!directory) bytes = sync.readFileSync(filename); }
  catch (failure) { if (!['ENOENT', 'ENOTDIR'].includes((failureProperty(failure, 'code') as string))) error = namedError(failure); }
  if (bytes !== null) try { value = parseConfigurationXml(bytes, 'xbmcmetadata'); } catch (failure) { error = namedError(failure); }
  return { bytes: bytes?.toString('base64') ?? null, directory, accepted: bytes === null ? null : error === null, value, error };
};

type ConfigurationSample = ReturnType<typeof import('./input.mts').nfoConfigurationInput>['core'][number];
type ConfigurationStep = { action: string; key?: string; retain?: string; values?: unknown; phase?: string; mode?: string };
export async function candidateNfoConfiguration(sample: ConfigurationSample, root: string) {
  const directory = path.join(root, 'config'), filename = path.join(directory, 'xbmcmetadata.xml'); await fs.mkdir(directory, { recursive: true });
  if (Object.hasOwn(sample, 'xml')) await fs.writeFile(filename, sample.xml!);
  let active: { index: number; action: string; key: string }, mode: string | undefined, observer: string | undefined;
  const warm = new Set<string>(), retained: Record<string, unknown> = {};
  type ReadObservation = { owner: typeof active; filename: string; bytes: string | null;
    parserFailure: unknown; sourceFailure: unknown; sourceFailurePayload?: unknown };
  const reads: ReadObservation[] = [], diagnostics: { owner: typeof active; error: unknown }[] = [];
  const snapshot = () => structuredClone({ current: Object.fromEntries([...warm].map(key => [key, store.getCurrentConfiguration(key)] as const)), retained,
    disk: disk(filename), linkedDisk: null, files: sync.readdirSync(directory).filter(name => name === 'xbmcmetadata.xml').sort() });
  const steps: { step: ConfigurationStep; accepted: boolean; result: unknown; error: unknown; failurePayload: unknown; state: ReturnType<typeof snapshot> }[] = [];
  const events: { phase: string; key: string; configuration: unknown; state: ReturnType<typeof snapshot> }[] = [];
  const store = new NamedConfigurationStore({ configurationDirectoryPath: directory, fileSystem: { ...fs, async readFile(name, ...args) {
    const attempt: ReadObservation = { owner: active, filename: name, bytes: null, parserFailure: null, sourceFailure: null };
    reads.push(attempt);
    if (mode === 'io') {
      const cause = Object.assign(new Error('Original storage failure.', { cause: null }), { code: 'fixture-read-cause', status: 503, statusCode: 507,
        details: { name: 'Storage business name', stack: 'Storage business stack' }, errors: [false, 0, '', null, undefined] });
      const failure = Object.assign(new Error('Controlled named read failure.', { cause }), { code: 'EIO', status: 500, statusCode: 500 });
      attempt.sourceFailure = (namedError(failure)); attempt.sourceFailurePayload = namedFailurePayload(failure); throw failure;
    }
    try {
      const bytes = await fs.readFile(name, ...args); attempt.bytes = bytes.toString('base64');
      try { parseConfigurationXml((bytes as Parameters<typeof parseConfigurationXml>[0]), 'xbmcmetadata'); } catch (error) { attempt.parserFailure = (namedError(error)); }
      return bytes;
    } catch (error) { attempt.sourceFailure = (namedError(error)); attempt.sourceFailurePayload = namedFailurePayload(error); throw error; }
  } }, onError: error => diagnostics.push({ owner: active, error: namedError(error) }) });
  store.on('updating', incoming => { events.push(structuredClone({ phase: 'updating', ...incoming, state: snapshot() }));
    if (observer === 'updating') throw new Error('Controlled named updating failure.'); });
  store.on('updated', incoming => { events.push(structuredClone({ phase: 'updated', ...incoming, state: snapshot() }));
    if (observer === 'updated') throw new Error('Controlled named updated failure.'); });
  try {
    const before = snapshot();
    const inputSteps: readonly ConfigurationStep[] = sample.steps;
    for (const [index, step] of inputSteps.entries()) {
      active = { index, action: step.action, key: step.key ?? sample.key }; let value: null | import('../../../../src/core/configuration-contract.js').ConfigurationValues = null, error = null, failed = false, failurePayload: ReturnType<typeof namedFailurePayload>;
      try {
        const key = active.key;
        if (step.action === 'get') { value = await store.getConfiguration((key as string)); warm.add(key); if (step.retain) retained[step.retain] = value; }
        else if (step.action === 'save') { const incoming = { ...defaultConfiguration('xbmcmetadata'), ...(namedExpand(step.values, root, (key as string)) as object) };
          if (step.retain) retained[step.retain] = incoming; await store.saveConfiguration((key as string), incoming); }
        else if (step.action === 'saveRetained') await store.saveConfiguration((key as string), (retained[requireFixture(step.retain, 'saved configuration name')] as Parameters<typeof store.saveConfiguration>[1]));
        else if (step.action === 'mutate') Object.assign(retained[requireFixture(step.retain, 'mutated configuration name')]!, namedExpand(step.values, root, (key as string)));
        else if (step.action === 'observer') observer = step.phase;
        else if (step.action === 'readMode') mode = step.mode;
        else if (step.action === 'physical' && step.mode === 'target-directory') { await fs.unlink(filename); await fs.mkdir(filename); }
        else if (step.action === 'physical' && step.mode === 'readonly') await fs.chmod(filename, 0o444);
        else if (step.action === 'physical' && step.mode === 'writable') await fs.chmod(filename, 0o666);
        else throw new Error('Unknown NFO configuration fixture operation.');
      } catch (failure) { failed = true; error = namedError(failure); failurePayload = namedFailurePayload(failure); }
      steps.push(structuredClone({ step, accepted: !failed, result: value, error, failurePayload, state: snapshot() }));
    }
    if (sample.name === 'real-read-io-failure') {
      const source = reads.find(read => fixtureField(read.sourceFailure, 'code') === 'EIO'); assert.ok(source);
      const delivered = fixtureValue(steps.find(row => fixtureValue(row, "step", "action") === 'get' && !fixtureValue(row, "accepted"))!, "failurePayload");
      assert.deepEqual(delivered, source.sourceFailurePayload);
      assert.deepEqual((fixtureValue(delivered, "cause") as Record<string, unknown>).details, { name: 'Storage business name', stack: 'Storage business stack' });
      assert.deepEqual((fixtureValue(delivered, "cause") as Record<string, unknown>).errors, [false, 0, '', null, undefined]);
    }
    return { name: sample.name, key: sample.key, root, before, steps, events, after: snapshot(), diagnostics, reads, filename };
  } finally { await store.close(); }
}
