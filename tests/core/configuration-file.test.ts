import { fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import { fixtureField } from '../helpers/required-fixture.ts';
import { observationVariants } from '../helpers/observation-variants.ts';
import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { XmlNode } from '../../src/core/xml.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadConfigurationFile } from './fixtures/configuration/codecs.mts';
import { parseConfigurationXml, readConfigurationDocument, defaultConfiguration } from './fixtures/configuration/codecs.mts';
import { parseLosslessJson } from '../../src/core/json.js';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { describeFile } from '../../tools/validation/inventory.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { configurationValue, configurationObservation, configurationJson } from './fixtures/configuration/observations.mts';
import { currentConfiguration, configurationProject, input } from './configuration-current.ts';
import { holdNativeFile, type NativeFileReceipt } from './native-file-holder.ts';


export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');

function fileAccessObservation(row: { beforeBytes: unknown; afterDirectory: unknown; accepted: unknown; error: unknown; value: unknown; afterBytes: unknown; rereadAccepted: unknown; reread: unknown }, access: { read: { succeeded: unknown; bytes?: unknown }; write: { succeeded: unknown } }, expected: { accessibleControl: { beforeBytes: unknown; accepted: unknown; afterDirectory: unknown; afterBytes: unknown; reread: ArrayLike<unknown> | { [s: string]: unknown; }; rereadAccepted: unknown; value: ArrayLike<unknown> | { [s: string]: unknown; } }; inputRead: { value: ArrayLike<unknown> | { [s: string]: unknown; }; accepted: unknown } }, sample: { root: string; plugin?: unknown; }, defaults: ArrayLike<unknown> | { [s: string]: unknown; }) {
  const control = expected.accessibleControl;
  assert.equal(typeof access.read!.succeeded, 'boolean');
  assert.equal(typeof access.write!.succeeded, 'boolean');
  if (access.read!.succeeded) assert.equal(access.read!.bytes, row.beforeBytes);
  assert.equal(control.beforeBytes, row.beforeBytes);
  assert.equal(control.accepted, true);
  assert.equal(row.afterDirectory, control.afterDirectory);
  const original = expected.inputRead, originalValue = configurationValue(original.value, sample.root);
  assert.equal(typeof original.accepted, 'boolean');
  const originalAccepted = access.read!.succeeded && original.accepted;
  const value = originalAccepted ? originalValue : configurationValue(defaults, sample.root);
  const writeRequired = !originalAccepted || (!sample.plugin && control.beforeBytes !== control.afterBytes);
  const accepted = !writeRequired || access.write!.succeeded;
  assert.equal(row.accepted, accepted);
  assert.equal(Boolean(row.error), !accepted);
  if (accepted) assert.deepEqual(configurationValue(row.value, sample.root), value);
  else assert.equal(row.value ?? null, null);
  if (!writeRequired || !access.write!.succeeded) assert.equal(row.afterBytes, row.beforeBytes);
  else assert.notEqual(row.afterBytes, null);
  const committed = writeRequired && access.write!.succeeded;
  const committedValue = originalAccepted ? configurationValue(control.reread, sample.root) : configurationValue(defaults, sample.root);
  assert.equal(row.rereadAccepted, committed ? originalAccepted ? control.rereadAccepted : true : original.accepted);
  assert.deepEqual(configurationValue(row.reread ?? null, sample.root), committed
    ? committedValue : original.accepted ? originalValue : null);
  assert.deepEqual(configurationValue(control.value, sample.root), original.accepted
    ? originalValue : configurationValue(defaults, sample.root));
  return { readSucceededBeforeOperation: access.read!.succeeded, writeSucceededBeforeOperation: access.write!.succeeded,
    originalAcceptedByNativeReader: original.accepted, writeRequired, accepted, value: accepted ? value : null,
    coldValue: committed ? committedValue : original.accepted ? originalValue : null };
}

test('configuration helper matches native recovery, canonical write admission and real file sharing, then native cold read', async t => {
  const { native, repeat, record } = await currentConfiguration();
  assert.ok(process.env.MEDIAMANAGER_JELLYFIN_DLL, 'Native configuration cold reads require MEDIAMANAGER_JELLYFIN_DLL and its assembly directory.');
  await fs.access(process.env.MEDIAMANAGER_JELLYFIN_DLL);
  const root = path.join(path.resolve(validationOutputRoot()), 'configuration-files'); await fs.mkdir(root);
  const observations: Array<{ name: unknown ; reread: unknown; coldError: unknown; }> = [], consumers: Array<{ name: string; root: string; filename: string }> = [] as { name: string; root: string; filename: string; }[], locks: NativeFileReceipt[] = [];
  for (const sample of input.filter(sample => sample.helper)) await t.test(sample.name, async () => {
    const expected = native.results.find((row: { name: string }) => row.name === sample.name), directory = path.join(root, sample.name); await fs.mkdir(directory);
    const filename = path.join(directory, 'config.xml');
    if (sample.directory) await fs.mkdir(filename); else if (expected.beforeBytes != null) await fs.writeFile(filename, Buffer.from(expected.beforeBytes, 'base64'));
    if (sample.readOnly) await fs.chmod(filename, 0o444);
    let holder: Awaited<ReturnType<typeof holdNativeFile>> | undefined, value: Awaited<ReturnType<typeof loadConfigurationFile>> | undefined, error: { code: ReturnType<typeof failureProperty>; message: ReturnType<typeof failureProperty> } | undefined, bytes: Awaited<ReturnType<typeof fs.readFile>> | undefined, reread: ReturnType<typeof parseConfigurationXml> | undefined, coldError: ReturnType<typeof failureProperty>;
    const readErrors: Array<{ code: unknown; message: unknown }> = [];
    const lock: NativeFileReceipt | null = sample.locked ? { name: sample.name } : null;
    if (lock) locks.push(lock);
    try {
      if (lock) holder = await holdNativeFile({ record, filename, mode: sample.lockMode ?? 'read', receipt: lock });
      try { value = await loadConfigurationFile(filename, sample.root, { processors: native.host.processorCount,
        rewriteValid: !sample.plugin, onError: (failure: { code: unknown; message: unknown; }) => readErrors.push({ code: failure.code, message: failure.message }) }); }
      catch (failure) { error = { code: failureProperty(failure, 'code'), message: failureProperty(failure, 'message') }; }
      await holder?.inspect();
    } finally {
      try { await holder?.release(); }
      finally {
        if (lock) await fs.writeFile(path.join(directory, 'lock.json'), configurationJson(lock), { flag: 'wx' });
        if (sample.readOnly) await fs.chmod(filename, 0o666);
      }
    }
    try { bytes = await fs.readFile(filename); reread = parseConfigurationXml(bytes, sample.root, { processors: native.host.processorCount }); }
    catch (failure) { coldError = failureProperty(failure, 'message'); }
    const initialActual = { name: sample.name, root: sample.root, accepted: !error, value, error, readErrors, reread, coldError,
      beforeBytes: expected.beforeBytes, afterBytes: bytes?.toString('base64') ?? null,
      rereadAccepted: bytes != null && !coldError,
      afterDirectory: (await fs.stat(filename)).isDirectory(), nativeFileSharing: expected.fileSharing };
    const actual: typeof initialActual & {
      nativeColdRead?: unknown;
      functionalAccess?: ReturnType<typeof fileAccessObservation>;
      nativeFunctionalAccess?: ReturnType<typeof fileAccessObservation>;
    } = initialActual;
    observations.push(actual);
    if (bytes) consumers.push({ name: sample.name, root: sample.root, filename });
    if (expected.afterBytes != null) {
      const nativeBytes = await fs.readFile(expected.filename);
      assert.equal(nativeBytes.toString('base64'), expected.afterBytes);
      const initialNativeColdRead = { filename: expected.filename, sha256: hash(nativeBytes) };
      const nativeColdRead: typeof initialNativeColdRead & { value?: ReturnType<typeof parseConfigurationXml>; error?: { code: unknown; message: unknown; } } = initialNativeColdRead;
      actual.nativeColdRead = nativeColdRead;
      try { nativeColdRead.value = parseConfigurationXml(nativeBytes, sample.root, { processors: native.host.processorCount }); }
      catch (failure) { nativeColdRead.error = { code: failureProperty(failure, 'code'), message: failureProperty(failure, 'message') }; }
      assert.equal(!nativeColdRead.error, expected.rereadAccepted);
      if (!nativeColdRead.error) assert.deepEqual(nativeColdRead.value, configurationValue(expected.reread, sample.root));
    }
    if (lock) {
      const repeated = repeat.results.find((row: { name: string }) => row.name === sample.name);
      assert.deepEqual(configurationObservation(expected.accessibleControl), configurationObservation(repeated.accessibleControl));
      assert.deepEqual(configurationValue(expected.inputRead.value, sample.root), configurationValue(repeated.inputRead.value, sample.root));
      assert.equal(expected.inputRead.accepted, repeated.inputRead.accepted);
      const admission = requireFixture(lock.nodeAccess?.find(row => row.phase === 'before-operation'), 'file sharing before the operation');
      actual.functionalAccess = fileAccessObservation(actual, admission, expected, sample, native.model.roots[sample.root].defaults);
      const nativeAccess = expected.fileSharing.before;
      actual.nativeFunctionalAccess = fileAccessObservation(expected, { read: nativeAccess.read,
        write: sample.plugin ? nativeAccess.sharedWrite : nativeAccess.exclusiveWrite }, expected, sample, native.model.roots[sample.root].defaults);
    } else {
      assert.equal(!error, expected.accepted); if (!error) assert.deepEqual(value, configurationValue(expected.value, sample.root));
      assert.deepEqual(reread ?? null, configurationValue(expected.reread, sample.root));
      assert.equal(actual.afterDirectory, expected.afterDirectory);
      if (error || expected.beforeBytes === expected.afterBytes) assert.equal(actual.afterBytes, expected.afterBytes);
    }
  });
  await fs.writeFile(path.join(root, 'observations.json'), configurationJson(observations), { flag: 'wx' });
  await fs.writeFile(path.join(root, 'locked-processes.json'), configurationJson(locks), { flag: 'wx' });
  const consumerInput = path.join(root, 'consumer-input.json'), consumerBytes = Buffer.from(configurationJson(consumers));
  await fs.writeFile(consumerInput, consumerBytes, { flag: 'wx' });
  const recording = await recordOracle({ project: configurationProject, output: path.join(root, 'native-reader'),
    args: ['consume', consumerInput, '{output}/native.json'] });
  const returnedFile = path.join(root, 'native-reader', 'native.json'), returnedBytes = await fs.readFile(returnedFile);
  const returned = parseLosslessJson(returnedBytes.toString('utf8')) as { results: Array<{ name: unknown; accepted: unknown; value: ArrayLike<unknown> | { [s: string]: unknown; }; root: string; } | { name: unknown; }>; inputSha256: string; assemblies: Array<{ name: string; }>; actualXmlSerializer: boolean; actualFiles: boolean };
  const comparison = returned!.results.map((row) => {
    const observed = observations.find(value => value.name === row.name);
    return { name: row.name, accepted: observationVariants(row).accepted, value: configurationValue(observationVariants(row).value!, observationVariants(row).root!), expected: observed!.reread ?? null, coldError: observed!.coldError };
  });
  await fs.writeFile(path.join(root, 'native-reader-proof.json'), configurationJson({ recording, comparison,
    input: await describeFile(consumerInput), output: await describeFile(returnedFile), actualNativeRead: true }), { flag: 'wx' });
  assert.equal(recording.passed, true); assert.equal(recording.build.status, 0); assert.equal(recording.process!.status, 0);
  assert.equal(recording.outputs.find(row => row.filename === returnedFile)?.sha256, hash(returnedBytes));
  assert.equal(returned!.inputSha256, hash(consumerBytes));
  for (const assembly of returned!.assemblies) assert.equal((await describeFile((fixtureValue(assembly, "filename") as string))).sha256, fixtureField(assembly, "sha256"));
  for (const name of ['Emby.Server.Implementations', 'MediaBrowser.Model', 'MediaBrowser.Providers']) {
    assert.equal(fixtureField(returned!.assemblies.find((row) => row.name === name), 'sha256'), native.assemblies.find((row: { name: string }) => row.name === name)?.sha256, name);
  }
  assert.equal(returned!.actualXmlSerializer, true); assert.equal(returned!.actualFiles, true);
  assert.deepEqual(returned!.results.map((row) => row.name), consumers.map(row => row.name));
  for (const row of comparison) { assert.equal(row.accepted, row.coldError == null, (row.name as string | Error | undefined)); if (row.accepted) assert.deepEqual(row.value, row.expected, (row.name as string | Error | undefined)); }
});

interface ExtensionElement { name: string; attrs: XmlNode['attributes']; text: string; children: ExtensionElement[] }

function unknown(node: XmlNode): ExtensionElement {
  const attrs = Object.fromEntries(Object.entries(node.attributes).filter(([name]) => !name.startsWith('xmlns')));
  return { name: node.name, attrs, text: node.text, children: node.children.map(unknown) };
}

test('configuration recovery retains unknown root, object, array and scalar attributes and mixed content', async () => {
  const root = path.join(path.resolve(validationOutputRoot()), 'configuration-unknown'); await fs.mkdir(root);
  const original = Buffer.from('<ServerConfiguration xmlns:u="urn:future" u:flag="a&#x9;b">before<u:root a="v">x<u:child/>y</u:root>after'
    + '<ServerName u:name="kept">001</ServerName><ContentTypes u:first="first"><u:extra>one</u:extra></ContentTypes>'
    + '<ContentTypes u:last="last"><NameValuePair u:pair="p"><Name u:name="n">test</Name><Value>movies</Value><u:inside>nested</u:inside></NameValuePair><u:extra>two</u:extra></ContentTypes>'
    + '<TrickplayOptions u:object="o"><Interval u:integer="i">+100</Interval><u:nested>before<u:child/>after</u:nested></TrickplayOptions></ServerConfiguration>');
  const filename = path.join(root, 'system.xml'); await fs.writeFile(filename, original);
  const before = readConfigurationDocument(original, 'server'), loaded = await loadConfigurationFile(filename, 'server'), after = readConfigurationDocument(await fs.readFile(filename), 'server');
  assert.deepEqual(loaded, before.value); assert.deepEqual(after.value, before.value);
  const originals = before.node.children.filter(node => node.name.startsWith('u:'));
  assert.deepEqual(after.node.children.filter(node => node.name.startsWith('u:')).map(unknown), originals.map(unknown));
  for (const [name, attribute] of [['ServerName', 'u:name'], ['TrickplayOptions', 'u:object']] satisfies [unknown, unknown][]) {
    assert.equal(after.node.children.find(node => node.name === name)!.attributes[attribute], before.node.children.find(node => node.name === name)!.attributes[attribute]);
  }
  const arrays = after.node.children.filter(node => node.name === 'ContentTypes');
  assert.deepEqual(arrays.map(node => node.attributes['u:first'] ?? node.attributes['u:last']), ['first', 'last']);
  assert.deepEqual(arrays.map(node => node.children.filter(child => child.name === 'u:extra').map(unknown)),
    before.node.children.filter(node => node.name === 'ContentTypes').map(node => node.children.filter(child => child.name === 'u:extra').map(unknown)));
  assert.match(after.node.text, /before/u); assert.match(after.node.text, /after/u);
  const item = arrays[1].children.find(node => node.name === 'NameValuePair'); assert.equal(item!.attributes['u:pair'], 'p');
  assert.equal(item!.children.find(node => node.name === 'Name')!.attributes['u:name'], 'n');
  assert.equal(item!.children.find(node => node.name === 'u:inside')!.text, 'nested');
  const options = after.node.children.find(node => node.name === 'TrickplayOptions');
  assert.equal(options!.children.find(node => node.name === 'Interval')!.attributes['u:integer'], 'i');
  const previousOptions = requireFixture(before.node.children.find(node => node.name === 'TrickplayOptions'), 'original trickplay options');
  const originalExtension = requireFixture(previousOptions.children.find(node => node.name === 'u:nested'), 'original trickplay extension');
  const currentExtension = requireFixture(options?.children.find(node => node.name === 'u:nested'), 'rewritten trickplay extension');
  assert.deepEqual(unknown(currentExtension), unknown(originalExtension));
});

test('configuration loading follows its configured linked directory and writes the actual target', async () => {
  const root = path.join(path.resolve(validationOutputRoot()), 'configuration-paths'); await fs.mkdir(root);
  const external = path.join(root, 'external'); await fs.mkdir(external); const filename = path.join(external, 'system.xml'), original = Buffer.from('<ServerConfiguration/>');
  await fs.writeFile(filename, original); const link = path.join(root, 'config'); await fs.symlink(external, link, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const value = await loadConfigurationFile(path.join(link, 'system.xml'), 'server');
    assert.deepEqual(value, defaultConfiguration('server'));
    assert.deepEqual(readConfigurationDocument(await fs.readFile(filename), 'server').value, value);
    assert.deepEqual(await fs.readFile(path.join(link, 'system.xml')), await fs.readFile(filename));
    assert.equal((await fs.lstat(link)).isSymbolicLink(), true);
  }
  finally { await fs.unlink(link); }
});
