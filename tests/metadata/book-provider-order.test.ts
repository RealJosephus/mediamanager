
import { requireFixture } from '../helpers/required-fixture.ts';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createTestRuntime } from '../helpers/runtime.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { bookInput, captureBook, recordBookCandidate, type NativeBook } from './fixtures/book-current/capture.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];
const input = await bookInput('order');
let native: NativeBook<'order'>, runtime: Awaited<ReturnType<typeof createTestRuntime>>, database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, directory: string;
before(async () => {
  native = (await captureBook('order')).native;
  directory = await mkdtemp(path.join(os.tmpdir(), 'book-order-'));
  database = await createPostgresTestDatabase(null, 'book_order');
  runtime = await createTestRuntime({ database, programDataPath: path.join(directory, 'program'),
    configurationDirectoryPath: path.join(directory, 'config'), storageConfiguration: path.join(directory, 'storage.json'),
    configuration: { IsStartupWizardCompleted: true }, serverId: 'book-order' });
});
after(async () => {
  try { await runtime?.close(); }
  finally {
    try { if (database) await dropPostgresTestDatabase(database); }
    finally {
      if (directory) {
        assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
        assert.ok(path.basename(directory).startsWith('book-order-'));
        await rm(directory, { recursive: true });
      }
    }
  }
});
const item = { Type: 'Book', Path: 'Z:\\Books\\book.epub', SupportsLocalMetadata: true };
const discover = <Value extends object>(settings: Value) => runtime.metadata!.registry.discover({ item, ...settings });

test('Book provider observations bind repeated actual CoreAppHost discovery and the supplied ProviderManager', async () => {
  assert.equal((await captureBook('order')).report.independentNativeCapturesAgree, true);
  assert.deepEqual(native.observed.map((row) => row.name), input.contexts.map((row: { name: unknown }) => row.name));
  assert.equal(runtime.plugins.get('book-metadata').status, 'active');
  const packageProviders = () => runtime.plugins.entries('metadata').find(plugin => plugin.id === 'book-metadata')?.providers;
  const installed = packageProviders();
  assert.equal(installed?.length, 5);
  const ids = new Set(installed?.map(provider => provider.id));
  await runtime.plugins.setEnabled('book-metadata', false);
  try {
    assert.equal(packageProviders(), undefined);
    assert.equal(discover({ includeDisabled: true }).some(provider => ids.has(provider.id)), false);
  } finally { await runtime.plugins.setEnabled('book-metadata', true); }
  assert.equal(packageProviders()?.length, 5);
  assert.deepEqual(discover({ kind: 'local' }).map((provider) => provider.name), native.exports.map((provider) => provider.Name));
});

test('the actual runtime registry retains discovered Book tie order and configured local-reader overrides', async () => {
  for (const sample of native.observed) {
    const context = requireFixture(input.contexts.find(row => row.name === sample.name), sample.name);
    const libraryOptions = context.libraryOrder === null ? {} : { LocalMetadataReaderOrder: context.libraryOrder };
    const globalOptions = { LocalMetadataReaderOrder: context.globalOrder };
    const providers = discover({ kind: 'local', libraryOptions, globalOptions }).map((value) => value.name);
    await recordBookCandidate('order', sample.name, { providers });
    assert.deepEqual(providers, sample.providers.map((value) => value.Name));
  }
});

test('same-named real Book local metadata and dynamic images use independent configuration capabilities', async () => {
  const name = 'EPUB Metadata';
  const selected = (settings: { kind: string; }) => discover(settings).filter((value) => value.name === name).map((value) => value.name);
  const local = <Value extends object>(settings: Value) => selected({ kind: 'local', ...settings });
  const image = <Value extends object>(settings: Value) => selected({ kind: 'image', ...settings });
  const disabled = { libraryOptions: { TypeOptions: [{ Type: 'Book', MetadataFetchers: [], ImageFetchers: [] }] } };
  assert.deepEqual(local(disabled), [name]); assert.deepEqual(image(disabled), []);
  const enabled = { libraryOptions: { TypeOptions: [{ Type: 'Book', MetadataFetchers: [], ImageFetchers: [name] }] } };
  assert.deepEqual(local(enabled), [name]); assert.deepEqual(image(enabled), [name]);
  const global = { globalOptions: { DisabledMetadataFetchers: [name], DisabledImageFetchers: [name] } };
  assert.deepEqual(local(global), [name]); assert.deepEqual(image(global), []);
  await recordBookCandidate('order', 'capabilities', { disabled: { local: local(disabled), image: image(disabled) },
    enabled: { local: local(enabled), image: image(enabled) }, global: { local: local(global), image: image(global) } });
});
