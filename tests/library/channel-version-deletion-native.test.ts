import { fixtureField } from '../helpers/required-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';


import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { idKey } from '../../src/library/records.js';
import { makeInput, primaryId, alternateIds } from './fixtures/channel-version-deletion/input.mts';
import { hash, comparable, errorRecord, observe, openScenario, projectRows, projectLinks, removeOwned, within } from './fixtures/channel-version-deletion/scenario.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance', 'postgres'];
const enabled = process.env.MEDIAMANAGER_JELLYFIN_DLL && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE && process.env.MEDIAMANAGER_TEST_POSTGRES;
const lookupValue = (item: null | import('../../src/library/native-item-entity-contracts.js').NativeItemEntity) => item == null ? null : { Id: idKey(item.Id), Name: item.Name, ParentId: item.ParentId ? idKey(item.ParentId) : null };

test('actual ordinary Video deletion reaches external SQL versions with one admitted provider operation', {
  skip: !enabled, timeout: 900000,
}, async t => {
  const input = makeInput(), bytes = Buffer.from(JSON.stringify(input));
  const output = path.join(validationOutputRoot(), 'channel-version-deletion-' + randomUUID()), privateRoot = path.join(output, 'private'); await mkdir(privateRoot, { recursive: true });
  const inputFile = path.join(output, 'input.json'); await writeFile(inputFile, bytes);
  const initialReport = { comparisons: [] as Array<{ name: ({ name: string; kind: string; count: number; outerProvider: boolean; outcome: string; })['name']; expected: unknown; actual: unknown; calls: (Awaited<ReturnType<typeof openScenario>>)['calls']; after: unknown; lookups: ({ Id: string; Name: unknown; ParentId: string | null; } | null)[]; parentCacheDiagnostics: { parentChildrenInvalidated: boolean; parentUserDataInvalidated: boolean; }; diagnostics: unknown } | { name: string; admissions: unknown; closed: unknown; calls: unknown[]; diagnostics: unknown }>, differences: [] as Array<{ name: string; actual: unknown; expected: unknown; error: ReturnType<typeof errorRecord> }>, hardFailures: [] as Array<{ name: string | undefined; error: ReturnType<typeof errorRecord> }>, componentAcceptance: false, phaseAcceptance: false, releaseAcceptance: false, cleanup: {} as { referenceVerified?: boolean; private?: boolean; errors?: unknown },
    boundary: { native: ['actual LibraryManager.DeleteItem recursion', 'actual ChannelManager and ISupportsDelete', 'actual repository and EF SQLite', 'real owned source/metadata bytes'],
      node: ['real PostgreSQL version links and persistence', 'typed live entities', 'PluginHost/SDK provider callbacks', 'ItemDeletionService', 'mapped metadata/source I/O', 'held shutdown owners'],
      controlled: ['external provider deletion', 'external-data marker directory', 'read-only streams and unsupported segment association'],
      excluded: ['native full HTTP host', 'production SQLite migration/import', 'catalog fetch', 'recording', 'encoding', 'live stream execution'] } };
  const report: typeof initialReport & { preparation?: unknown; sourceBindings?: Array<{ path: string; sha256: string; }>; failure?: unknown } = initialReport;
  let current: Awaited<ReturnType<typeof currentNativeReference>> | undefined, failure;
  const compare = (name: string, actual: unknown, expected: unknown) => { try { assert.deepEqual(actual, expected, name); } catch (error) { report.differences.push({ name, actual, expected, error: errorRecord((error as { nativeException: unknown; name: unknown; status: unknown; statusCode: unknown; message: unknown; stack: unknown; })) }); } };
  const runCase = (name: string | undefined, operation: () => Promise<void>) => t.test(name, { timeout: 180000 }, async () => { try { await operation(); } catch (error) { report.hardFailures.push({ name, error: errorRecord((error as { nativeException: unknown; name: unknown; status: unknown; statusCode: unknown; message: unknown; stack: unknown; })) }); throw error; } });
  try {
    current = await currentNativeReference(); report.preparation = current.preparation;
    report.sourceBindings = await current.sourceBindings(['Emby.Server.Implementations/Library/LibraryManager.cs', 'src/Jellyfin.LiveTv/Channels/ChannelManager.cs',
      'Emby.Server.Implementations/Library/MediaSourceManager.cs', 'Emby.Server.Implementations/IO/ManagedFileSystem.cs',
      'MediaBrowser.Controller/Channels/ISupportsDelete.cs', 'MediaBrowser.Controller/Entities/Video.cs', 'MediaBrowser.Controller/Entities/BaseItem.cs',
      'MediaBrowser.Controller/Library/DeleteOptions.cs', 'Jellyfin.Server.Implementations/Item/LinkedChildrenService.cs',
      'Jellyfin.Server.Implementations/Item/ItemPersistenceService.cs', 'Jellyfin.Server.Implementations/Item/BaseItemRepository.cs',
      'Jellyfin.Server.Implementations/Item/BaseItemMapper.cs']);
    const receipt = await recordOracle({ project: 'tests/library/fixtures/channel-version-deletion/Oracle.csproj', output: path.join(output, 'native'),
      args: [inputFile, '{output}/native.json', path.join(privateRoot, 'native')] }); assert.equal(receipt.passed, true);
    const nativeBytes = await readFile(path.join(output, 'native/native.json')), native = parseLosslessJson(nativeBytes.toString()) as { inputSha256: string; mediaExecutionStarted: boolean; sqliteNative: { explicitResolver: boolean }; assemblies: unknown; results: unknown[]; [key: string]: unknown };
    assert.equal(native!.inputSha256, hash(bytes)); assert.equal(receipt.outputs.find(value => path.basename(value.filename) === 'native.json')!.sha256, hash(nativeBytes));
    for (const field of ['actualLibraryManager', 'actualChannelManager', 'actualEfPersistence', 'controlledExternalProvider']) assert.equal(native![field], true, field);
    assert.equal(native!.mediaExecutionStarted, false); assert.equal(native!.sqliteNative.explicitResolver, true);
    for (const assembly of [...(native!.assemblies as unknown[]), native!.sqliteNative]) assert.equal(hash(await readFile((fixtureValue(assembly, "filename") as Parameters<typeof readFile>[0]))), fixtureValue(assembly, "sha256"));
    assert.equal(native!.results.length, input.cases.length);
    for (const [index, sample] of input.cases.entries()) await runCase(sample.name, async () => {
      const expected = native!.results[index]; assert.equal((expected as Record<string, unknown>).name, sample.name);
      assert.equal((fixtureValue(expected, "beforeRows") as Array<Record<string, unknown>>).filter((row) => row.Type === 'PLACEHOLDER').length, 1);
      assert.equal((fixtureValue(expected, "before") as Array<Record<string, unknown>>)[0].id, primaryId); assert.equal((fixtureValue(expected, "before") as Array<Record<string, unknown>>)[0].primaryVersionId, null); assert.equal((fixtureValue(expected, "before") as Array<Record<string, unknown>>)[0].ownerId, '0'.repeat(32));
      assert.equal(projectLinks(((expected as Record<string, unknown>).beforeLinks as Array<{ ParentId: unknown; ChildId: unknown; ChildType: string | number; SortOrder: unknown; }>)).filter((link) => link.ParentId === primaryId).length, sample.count);
      if (fixtureValue(sample, "clearWarmVersions")) { assert.equal((fixtureValue(expected, "before") as Array<Record<string, unknown>>)[0].linkedCount, 0); assert.equal((fixtureValue(expected, "before") as Array<Record<string, unknown>>)[0].localCount, 0); }
      if (fixtureValue(sample, "failure")) assert.equal(fixtureField((fixtureValue(expected, "action") as Record<string, unknown>).failure, "status"), fixtureValue(sample, "failure"), 'The exact native controlled provider failure is required.');
      else assert.equal((fixtureValue(expected, "action") as Record<string, unknown>).failure, undefined, 'Actual native metadata/SQL deletion must succeed: ' + stringifyNativeJson((expected as Record<string, unknown>).action));
      const nativeProviders = (fixtureValue(expected, "calls") as Array<Record<string, unknown>>).filter((value) => value.kind === 'provider');
      assert.deepEqual(nativeProviders.map((value) => value.externalId), fixtureValue(sample, "survivor") ? [] : alternateIds.slice(0, sample.count).map((_, at) => 'owned-external-' + at));
      assert.ok(nativeProviders.every((value) => value.canBeCanceled === false));
      if (!sample.outerProvider && !fixtureValue(sample, "survivor")) assert.ok(nativeProviders.length > 0, 'Fresh recursive native DeleteOptions restores the provider default.');
      if (fixtureValue(sample, "failure")) {
        const prefix = fixtureValue(sample, "failAt") === 1 ? ['provider', 'external', 'persist', 'event', 'provider'] : ['provider'];
        assert.deepEqual((fixtureValue(expected, "calls") as Array<Record<string, unknown>>).map((value) => value.kind), prefix);
        assert.equal((fixtureValue(expected, "after") as Array<Record<string, unknown>>)[0].row, true); assert.equal((fixtureValue(expected, "after") as Array<Record<string, unknown>>)[0].internalMetadata, true); assert.equal((fixtureValue(expected, "after") as Array<Record<string, unknown>>)[0].externalMetadata, true);
        assert.equal((fixtureValue(expected, "after") as Array<Record<string, unknown>>)[1].row, fixtureValue(sample, "failAt") !== 1); assert.equal(fixtureValue((fixtureValue(expected, "after") as unknown[]).at(-1), "row"), true);
      } else {
        assert.equal((fixtureValue(expected, "after") as Array<Record<string, unknown>>)[0].row, false); assert.equal((fixtureValue(expected, "after") as Array<Record<string, unknown>>)[0].internalMetadata, false); assert.equal((fixtureValue(expected, "after") as Array<Record<string, unknown>>)[0].externalMetadata, false);
        assert.equal((fixtureValue(expected, "after") as Array<Record<string, unknown>>)[1].row, fixtureValue(sample, "survivor") === true);
        assert.equal((fixtureValue(expected, "after") as Array<Record<string, unknown>>)[1].primaryVersionId, null); assert.equal((fixtureValue(expected, "after") as Array<Record<string, unknown>>)[1].ownerId, '0'.repeat(32));
      }
      const fixture = await openScenario(sample, (expected as { beforeRows: Array<ArrayLike<unknown> | { [s: string]: unknown; }>; root: { length: number | undefined; }; beforeLinks: Array<{ ParentId: unknown; ChildId: unknown; ChildType: string | number; SortOrder: unknown; }>; }), path.join(privateRoot, 'node-' + index));
      try {
        assert.equal(fixture.primary!.SourceType, 'Library'); assert.ok(fixture.tracked.slice(1).every(item => item!.SourceType === 'Channel'));
        const lookupValues = await Promise.all(fixture.tracked.map(async item => {
          const loaded = await fixture.items.getItemById(item!.Id); return { Id: idKey(loaded!.Id), Name: loaded!.Name };
        }));
        compare(sample.name + ': initial lookup values', lookupValues, fixture.tracked.map(item => {
          const row = (fixtureValue(expected, "beforeRows") as Array<Record<string, unknown>>).find((row) => idKey(row.Id) === idKey(item!.Id)); return { Id: idKey(row!.Id), Name: row!.Name };
        }));
        compare(sample.name + ': initial exact live frame', await fixture.state(), ((expected as Record<string, unknown>).before as Parameters<typeof compare>[2]));
        const actual = await observe(() => fixture.operation()); await fixture.drainEvents();
        compare(sample.name + ': actual action result', comparable(actual), comparable((expected as Record<string, unknown>).action!));
        const calls = (values: ReadonlyArray<{ kind: string; state?: unknown }>) => values.map(value => value.kind === 'provider'
          ? { kind: value.kind, externalId: fixtureField(value, 'externalId'), state: value.state } : value);
        compare(sample.name + ': actual provider/metadata/SQL/event prefix', calls(fixture.calls), calls(((expected as Record<string, unknown>).calls as Array<{ kind: string; id: string; parentId: string | null; } & { state?: unknown; }>)));
        for (const value of fixture.calls.filter(value => value.kind === 'provider')) { assert.equal(fixtureValue(value, "pluginSignal"), true); assert.equal(fixtureValue(value, "signalAborted"), false); }
        compare(sample.name + ': final live/cache/file frame', await fixture.state(), ((expected as Record<string, unknown>).after as Parameters<typeof compare>[2]));
        compare(sample.name + ': final SQL rows', await fixture.rows(), projectRows(((expected as Record<string, unknown>).rows as Array<{ Id: unknown; Name: unknown; ParentId: unknown; OwnerId: unknown; PrimaryVersionId: unknown; }>)));
        compare(sample.name + ': final SQL version relationships', await fixture.savedLinks(), projectLinks(((expected as Record<string, unknown>).links as Array<{ ParentId: unknown; ChildId: unknown; ChildType: string | number; SortOrder: unknown; }>)));
        const lookups = await Promise.all(fixture.tracked.map(async item => lookupValue(await fixture.items.getItemById(item!.Id))));
        compare(sample.name + ': final item lookup values', lookups, fixture.tracked.map(item => lookupValue(((fixtureValue(expected, "rows") as Array<Record<string, unknown>>).find((row) => idKey(row.Id) === idKey(item!.Id)) as null | import('../../src/library/native-item-entity-contracts.js').NativeItemEntity))));
        assert.deepEqual(await readFile(fixture.primary!.Path!), Buffer.from([1, 3, 5, 7]));
        if (fixtureValue(sample, "survivor")) assert.deepEqual(await readFile(fixture.tracked[1]!.Path!), Buffer.from([2, 4, 6, 8]));
        await fixture.released(); assert.deepEqual(fixture.diagnostics, [], stringifyNativeJson((fixture.diagnostics as Array<Parameters<typeof errorRecord>[0]>).map(errorRecord)));
        report.comparisons.push({ name: sample.name, expected, actual, calls: fixture.calls, after: await fixture.state(), lookups, parentCacheDiagnostics: fixture.parentState(), diagnostics: fixture.diagnostics.map(errorRecord) });
      } finally { await fixture.close(); }
    });
    for (const outerProvider of [false, true]) await runCase('primary Video reserves provider dependency before metadata await: outer=' + outerProvider, async () => {
      const sample = { ...input.cases[3], outerProvider }, expected = native!.results[3];
      const entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>(); let armed = false, held = false, fixture: Awaited<ReturnType<typeof openScenario>> | undefined, pending: ReturnType<NonNullable<typeof fixture>["operation"]> | undefined, closing: Promise<void> | undefined;
      try {
        fixture = await openScenario(sample, (expected as { beforeRows: Array<ArrayLike<unknown> | { [s: string]: unknown; }>; root: { length: number | undefined; }; beforeLinks: Array<{ ParentId: unknown; ChildId: unknown; ChildType: string | number; SortOrder: unknown; }>; }), path.join(privateRoot, 'node-held-' + outerProvider), {
          beforeContext: async (reference: unknown) => { if (armed && !held && idKey(reference) === primaryId) { held = true; entered.resolve(); await proceed.promise; } },
        });
        let admissions = 0; const admit = fixture.channels.admitOperation.bind(fixture.channels); fixture.channels.admitOperation = (...args) => { admissions++; return admit(...args); };
        armed = true; pending = fixture.operation(); void pending.catch(() => {});
        await within(entered.promise, 'primary metadata context after synchronous admission'); assert.equal(admissions, 1);
        let closed = false; closing = fixture.channels.close().then(() => { closed = true; }); fixture.metadata.cancel();
        await assert.rejects(fixture.channels.deleteItem(fixture.tracked[1]!), { status: 503 }); assert.equal(admissions, 2); assert.equal(closed, false);
        proceed.resolve(); assert.deepEqual(await within(pending, 'recursive SQL/provider deletion'), { DeleteFileLocation: false, DeleteFromExternalProvider: outerProvider });
        await within(closing, 'provider owner drain'); await fixture.drainEvents(); assert.equal(closed, true); assert.equal(admissions, 2);
        assert.deepEqual(fixture.calls.map(value => value.kind), ['provider', 'external', 'persist', 'event', 'external', 'persist', 'event']);
        assert.ok(fixture.calls.filter(value => value.kind === 'provider').every((value) => fixtureValue(value, "signalAborted") === false));
        assert.ok((await fixture.state()).every(value => !value.row && !value.internalMetadata && !value.externalMetadata));
        await fixture.released(); assert.deepEqual(fixture.diagnostics, [], stringifyNativeJson((fixture.diagnostics as Array<Parameters<typeof errorRecord>[0]>).map(errorRecord)));
        report.comparisons.push({ name: 'held primary outer=' + outerProvider, admissions, closed, calls: fixture.calls, diagnostics: fixture.diagnostics.map(errorRecord) });
      } finally { proceed.resolve(); await Promise.allSettled([pending, closing]); await fixture?.close(); }
    });
    assert.deepEqual(report.hardFailures, [], stringifyNativeJson(report.hardFailures)); assert.deepEqual(report.differences, [], stringifyNativeJson(report.differences)); report.componentAcceptance = true;
  } catch (error) { failure = error; throw error; }
  finally {
    report.failure = failure ? errorRecord((failure as { nativeException: unknown; name: unknown; status: unknown; statusCode: unknown; message: unknown; stack: unknown; })) : null; const cleanup = [];
    try { await current?.finish(); report.cleanup.referenceVerified = true; } catch (error) { cleanup.push(error); }
    try { await removeOwned(output, privateRoot); report.cleanup.private = true; } catch (error) { cleanup.push(error); }
    if (cleanup.length) { report.componentAcceptance = false; report.cleanup.errors = (cleanup as Array<Parameters<typeof errorRecord>[0]>).map(errorRecord); }
    try { await writeFile(path.join(output, 'comparison.json'), JSON.stringify(report, (_key, value) => typeof value === 'bigint' ? JSON.rawJSON(value.toString()) : value, 2)); } catch (error) { cleanup.push(error); }
    if (cleanup.length) throw new AggregateError(failure ? [failure, ...cleanup] : cleanup, ((failureProperty(failure, 'message') ?? 'Version deletion component cleanup failed.') as string), failure ? { cause: failure } : undefined);
  }
});
