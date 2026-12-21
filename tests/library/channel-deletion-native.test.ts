import { fixtureObject, fixtureValue } from '../helpers/required-fixture.ts';


import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { stringifyNativeJson, parseLosslessJson } from '../../src/core/json.js';
import { idKey } from '../../src/library/records.js';
import { makeInput, targetId, missingId } from './fixtures/channel-deletion/input.mts';
import { hash, comparable, errorRecord, openScenario, observe, removeOwned, within, type ChannelDeletionSeed } from './fixtures/channel-deletion/scenario.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance', 'postgres'];
const enabled = process.env.MEDIAMANAGER_JELLYFIN_DLL && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE && process.env.MEDIAMANAGER_TEST_POSTGRES;
const lookupValue = (item: null | import('../../src/library/native-item-entity-contracts.js').NativeItemEntity) => item == null ? null : { Id: idKey(item.Id), Name: item.Name, ParentId: item.ParentId ? idKey(item.ParentId) : null };

test('actual Channel CanDelete, DTO overloads and LibraryManager external deletion match the SDK host and PostgreSQL lifecycle', {
  skip: !enabled, timeout: 900000,
}, async t => {
  const input = makeInput(), bytes = Buffer.from(JSON.stringify(input));
  const output = path.join(validationOutputRoot(), 'channel-deletion-' + randomUUID()), privateRoot = path.join(output, 'private'); await mkdir(privateRoot, { recursive: true });
  const inputFile = path.join(output, 'input.json'); await writeFile(inputFile, bytes);
  const initialReport = { comparisons: [] as Record<string, unknown>[], differences: [] as Array<{ name: string; actual: unknown; expected: unknown; error: ReturnType<typeof errorRecord> }>, hardFailures: [] as Array<{ name: string | undefined; error: ReturnType<typeof errorRecord> }>, requestDiagnostics: [] as Array<{ name: string; method: string; route: string; wire: unknown; native: unknown; providerFailures: (Awaited<ReturnType<typeof openScenario>>)['providerFailures']; providerConsumerCalls: (Awaited<ReturnType<typeof openScenario>>)['providerConsumerCalls']; providerDirectory: (Awaited<ReturnType<typeof openScenario>>)['providerDirectory']; providerSourceHash: (Awaited<ReturnType<typeof openScenario>>)['providerSourceHash'] }>, componentAcceptance: false, phaseAcceptance: false, releaseAcceptance: false, cleanup: {} as { referenceVerified?: boolean; private?: boolean; errors?: unknown },
    boundary: { native: ['ChannelManager', 'BaseItem virtual permission', 'DtoService list/detail', 'LibraryController direct action', 'LibraryManager.DeleteItem', 'EF SQLite persistence', 'owned metadata/source bytes'],
      node: ['PluginHost/SDK', 'PostgreSQL', 'ItemCreationService', 'ItemDeletionService', 'ExternalDataManager', 'real HTTP DELETE'],
      controlled: ['external provider methods', 'external-data directory declaration', 'user-data read dependencies', 'active-recording DTO association'],
      excluded: ['full native MVC host', 'external catalog fetching', 'recording', 'encoding', 'live stream execution', 'production SQLite import'] } };
  const report: typeof initialReport & { preparation?: unknown; sourceBindings?: Array<{ path: string; sha256: string; }>; failure?: unknown } = initialReport;
  let current: Awaited<ReturnType<typeof currentNativeReference>> | undefined, failure;
  const compare = <Expected>(name: string, actual: unknown, expected: Expected) => { try { assert.deepEqual(actual, expected, name); } catch (error) { report.differences.push({ name, actual, expected, error: errorRecord(error!) }); } };
  const runCase = (name: string | undefined, operation: () => Promise<void>) => t.test(name, { timeout: 180000 }, async () => { try { await operation(); } catch (error) { report.hardFailures.push({ name, error: errorRecord(error!) }); throw error; } });
  try {
    current = await currentNativeReference(); report.preparation = current.preparation;
    report.sourceBindings = await current.sourceBindings(['src/Jellyfin.LiveTv/Channels/ChannelManager.cs', 'MediaBrowser.Controller/Channels/ISupportsDelete.cs',
      'MediaBrowser.Controller/Entities/BaseItem.cs', 'MediaBrowser.Controller/Entities/Video.cs', 'MediaBrowser.Controller/Entities/Folder.cs',
      'MediaBrowser.Controller/Channels/Channel.cs', 'MediaBrowser.Controller/Playlists/Playlist.cs', 'MediaBrowser.Controller/Entities/Movies/BoxSet.cs',
      'Emby.Server.Implementations/Dto/DtoService.cs', 'Emby.Server.Implementations/Library/LibraryManager.cs', 'Jellyfin.Api/Controllers/LibraryController.cs',
      'Jellyfin.Server.Implementations/Item/ItemPersistenceService.cs', 'Jellyfin.Server.Implementations/Item/BaseItemRepository.cs',
      'Jellyfin.Server.Implementations/Item/BaseItemMapper.cs', 'src/Jellyfin.Database/Jellyfin.Database.Implementations/ModelConfiguration/BaseItemConfiguration.cs',
      'MediaBrowser.Controller/Library/DeleteOptions.cs', 'Jellyfin.Api/Controllers/LiveTvController.cs', 'MediaBrowser.Controller/Entities/SourceType.cs',
      'Jellyfin.Api/Middleware/ExceptionMiddleware.cs']);
    const receipt = await recordOracle({ project: 'tests/library/fixtures/channel-deletion/Oracle.csproj', output: path.join(output, 'native'),
      args: [inputFile, '{output}/native.json', path.join(privateRoot, 'native')] }); assert.equal(receipt.passed, true);
    const nativeBytes = await readFile(path.join(output, 'native/native.json')), native = parseLosslessJson(nativeBytes.toString()) as { inputSha256: string; mediaExecutionStarted: boolean; results: Array<ChannelDeletionSeed & { after: unknown; action: Parameters<typeof comparable>[0] }>; assemblies: unknown; sqliteNative: unknown; [key: string]: unknown };
    assert.equal(native!.inputSha256, hash(bytes)); assert.equal(receipt.outputs.find(value => path.basename(value.filename) === 'native.json')!.sha256, hash(nativeBytes));
    for (const field of ['actualChannelManager', 'actualLibraryManagerDeletion', 'actualDtoService', 'actualEfPersistence', 'nativeLibraryControllerExecuted']) assert.equal(native![field], true, field);
    assert.equal(native!.mediaExecutionStarted, false);
    assert.equal(native!.results.length, input.permissions.length + input.deletions.length);
    for (const assembly of [...(native!.assemblies as unknown[]), native!.sqliteNative]) assert.equal(hash(await readFile((fixtureValue(assembly, "filename") as Parameters<typeof readFile>[0]))), fixtureValue(assembly, "sha256"));
    for (const [index, sample] of input.permissions.entries()) await runCase(sample.name, async () => {
      const expected = native!.results[index]; assert.equal(fixtureValue(expected, "name"), sample.name); assert.equal(fixtureValue(expected, "lane"), 'permissions');
      assert.equal((fixtureValue(expected, "beforeRows") as Array<Record<string, unknown>>).filter((row) => row.Type === 'PLACEHOLDER').length, 1, 'The actual EF seed is retained in the PostgreSQL input.');
      for (const stage of ['direct', 'precomputed', 'projected', 'projectedDetail']) {
        const status = stage.startsWith('projected') ? fixtureValue(sample, "dtoFailure") ?? fixtureValue(sample, "failure") : fixtureValue(sample, "failure");
        if (status) assert.equal((expected[(stage as keyof typeof expected)] as { failure: { status: unknown } }).failure?.status, status, sample.name + ': actual native ' + stage);
        else assert.equal(fixtureValue(expected, stage, "failure"), undefined, sample.name + ': actual native ' + stage + ' must succeed: ' + stringifyNativeJson(expected[(stage as keyof typeof expected)]));
      }
      const fixture = await openScenario(sample, expected, path.join(privateRoot, 'node-permission-' + index));
      try {
        compare(sample.name + ': actual dynamic source type', fixture.target.SourceType, (fixtureValue(expected, "sourceType") as ReturnType<typeof import('./fixtures/channel-deletion/scenario.mts').comparable>));
        if (fixtureValue(sample, "active")) { assert.equal(fixtureValue(expected, "sourceType"), 'LiveTV'); assert.equal(fixtureValue(expected, "calls", "length"), 0); }
        const actual = await fixture.permissions();
        for (const stage of (['direct', 'precomputed', 'projected', 'projectedDetail'] as const)) compare(sample.name + ': ' + stage, comparable(actual[stage]), comparable(fixtureObject(expected)[stage] as Parameters<typeof comparable>[0]));
        compare(sample.name + ': actual provider evaluation order/input', fixture.calls, (fixtureValue(expected, "calls") as ReturnType<typeof import('./fixtures/channel-deletion/scenario.mts').comparable>));
        compare(sample.name + ': no deletion side effects', await fixture.state(), expected.after!);
        if (sample.type === 'Playlist') {
          assert.equal(fixtureValue(expected, "direct", "value"), true); assert.equal(fixtureValue(expected, "precomputed", "value"), false);
          assert.equal(fixtureValue(expected, "projected", "value", "CanDelete"), false); assert.equal(fixtureValue(expected, "projectedDetail", "value", "CanDelete"), true);
        }
        if (fixtureValue(sample, "warmName")) {
          assert.equal((await fixture.items.getItemById(targetId))!.Name, fixtureValue(sample, "warmName"));
          assert.ok(fixture.calls.every(value => value.kind !== 'canDelete' || fixtureValue(value, "Name") === fixtureValue(sample, "warmName")));
          assert.equal((await fixture.database.rows('BaseItems', { where: { Id: fixture.target.Id } }))[0].Name, 'Stored target');
        }
        await fixture.released(); assert.deepEqual(fixture.diagnostics, [], stringifyNativeJson((fixture.diagnostics as Array<Parameters<typeof errorRecord>[0]>).map(errorRecord)));
        report.comparisons.push({ name: sample.name, expected, actual, calls: fixture.calls, parentCacheDiagnostics: fixture.parentState(), diagnostics: fixture.diagnostics.map(errorRecord) });
      } finally { await fixture.close(); }
    });
    for (const [index, sample] of input.deletions.entries()) await runCase(sample.name, async () => {
      const expected = native!.results[input.permissions.length + index]; assert.equal(fixtureValue(expected, "name"), sample.name); assert.equal(fixtureValue(expected, "lane"), 'deletions');
      assert.equal((fixtureValue(expected, "beforeRows") as Array<Record<string, unknown>>).filter((row) => row.Type === 'PLACEHOLDER').length, 1);
      if (fixtureValue(sample, "failure")) assert.equal(expected.action.failure?.status, fixtureValue(sample, "failure"));
      else assert.equal(fixtureValue(expected, "action", "failure"), undefined, 'Every declared native success must pass actual metadata and EF deletion: ' + stringifyNativeJson(fixtureValue(expected, "action")));
      if (sample.controller && !fixtureValue(sample, "failure")) assert.equal(fixtureValue(expected, "action", "value", "status"), (fixtureValue(sample, "actionStatus") as number | null | undefined) ?? 204, sample.name + ': declared native action status');
      const fixture = await openScenario(sample, expected, path.join(privateRoot, 'node-delete-' + index));
      try {
        let actual: Parameters<typeof comparable>[0], wire: { status: number; body: string; errors: ReturnType<typeof errorRecord>[] } | undefined;
        if (sample.controller) {
          const route = fixtureValue(sample, "batch") ? '/Items?Ids=' + targetId + ',' + missingId : (fixtureValue(sample, "recordingController") ? '/LiveTv/Recordings/' : '/Items/') + targetId;
          wire = await fixture.http(async (base, errors) => {
            if (fixtureValue(sample, "recordingController")) {
              const before = await fixture.state();
              const outside = await fetch(base + route, { method: 'DELETE' });
              await outside.text();
              assert.equal(outside.status, 404);
              await fixture.drainEvents();
              assert.deepEqual(await fixture.state(), before);
              assert.deepEqual(fixture.calls, []);
              assert.deepEqual(fixture.providerConsumerCalls, []);
              await fixture.publishRecordingRoot();
            }
            const response = await fetch(base + route, { method: 'DELETE' }), body = await response.text();
            return { status: response.status, body, errors: [...errors] };
          });
          report.requestDiagnostics.push({ name: sample.name, method: 'DELETE', route, wire, native: fixtureValue(expected, "action"),
            providerFailures: fixture.providerFailures, providerConsumerCalls: fixture.providerConsumerCalls,
            providerDirectory: fixture.providerDirectory, providerSourceHash: fixture.providerSourceHash });
          if (fixtureValue(sample, "failure")) {
            assert.equal(wire.status, fixtureValue(expected, "action", "failure", "status"));
            assert.equal(wire.body, 'Error processing request.');
            for (const diagnostic of (fixtureValue(wire, "errors") as { status: unknown }[])) assert.equal(diagnostic.status, wire.status);
            actual = { failure: { status: wire.status, body: wire.body } };
          } else { assert.deepEqual(wire.errors, []); actual = { value: { status: wire.status } }; }
        } else actual = await observe(() => fixture.deleteDirect());
        for (const producer of fixture.providerFailures) {
          const providerFile = fileURLToPath(producer.entryUrl), relative = path.relative(path.resolve(fixture.providerDirectory), path.resolve(providerFile));
          assert.equal(relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative), false, 'Provider source stays in this scenario\'s installed package root.');
          assert.equal(hash(await readFile(providerFile)), fixture.providerSourceHash);
        }
        compare(sample.name + ': actual action result', comparable(actual), comparable(expected.action));
        compare(sample.name + ': admitted deletion inputs', fixture.providerConsumerCalls.map(({ id, externalId }) => ({ id, externalId })),
          sample.deleteFromExternalProvider && fixtureValue(expected, "sourceType") === 'Channel' && !fixtureValue(sample, "retained") ? [{ id: targetId, externalId: sample.externalId }] : []);
        await fixture.drainEvents();
        const calls = (values: typeof fixture['calls']) => values.map((value) => value.kind === 'delete' ? { kind: value.kind, name: fixtureValue(value, "name"), externalId: fixtureValue(value, "externalId") } : value);
        compare(sample.name + ': provider, metadata, persistence and event prefix', calls(fixture.calls), calls((fixtureValue(expected, "calls") as Parameters<typeof calls>[0])));
        for (const value of (fixtureValue(expected, "calls") as Array<Record<string, unknown>>).filter((value) => value.kind === 'delete')) assert.equal(value.canBeCanceled, false);
        for (const value of fixture.calls.filter(value => value.kind === 'delete')) { assert.equal(fixtureValue(value, "pluginSignal"), true); assert.equal(fixtureValue(value, "signalAborted"), false); }
        if (fixtureValue(sample, "recordingController")) { assert.equal((fixtureValue(expected, "calls") as Array<Record<string, unknown>>).some((value) => value.kind === 'canDelete'), false); assert.equal(fixture.calls.some(value => value.kind === 'canDelete'), false); }
        compare(sample.name + ': physical/persisted/cache state', await fixture.state(), expected.after!);
        assert.equal((expected.after as Record<string, unknown>).source, true, 'External media deletion must not delete local source bytes.');
        const retained = Boolean(fixtureValue(sample, "failure") || fixtureValue(sample, "retained"));
        assert.equal((expected.after as Record<string, unknown>).row, retained);
        assert.equal((expected.after as Record<string, unknown>).internalMetadata, retained);
        assert.equal((expected.after as Record<string, unknown>).externalMetadata, retained);
        if (!retained) { assert.equal(fixtureValue((fixtureValue(expected, "calls") as unknown[]).at(-1)!, "kind"), 'event'); assert.equal(fixtureValue(fixtureValue((fixtureValue(expected, "calls") as unknown[]).at(-1)!, "state"), "row"), false); assert.equal(fixtureValue(fixtureValue((fixtureValue(expected, "calls") as unknown[]).at(-1)!, "state"), "cached"), false); }
        if (fixtureValue(sample, "retained")) assert.deepEqual(fixture.calls.map(value => value.kind), ['canDelete']);
        const rows = (await fixture.database.rows('BaseItems')).map(row => ({ Id: idKey(row.Id), Name: row.Name, ParentId: row.ParentId ? idKey(row.ParentId) : null })).sort((a, b) => a.Id.localeCompare(b.Id));
        compare(sample.name + ': final SQL rows', rows, (fixtureValue(expected, "rows") as Array<Record<string, unknown>>).map((row) => ({ ...row, Id: idKey(row.Id), ParentId: row.ParentId ? idKey(row.ParentId) : null })).sort((a, b) => a.Id.localeCompare(b.Id)));
        const lookup = lookupValue(await fixture.items.getItemById(targetId));
        compare(sample.name + ': final item lookup value', lookup, lookupValue(((fixtureValue(expected, "rows") as Array<Record<string, unknown>>).find((row) => idKey(row.Id) === targetId) as null | import('../../src/library/native-item-entity-contracts.js').NativeItemEntity)));
        await fixture.released(); assert.deepEqual(fixture.diagnostics, [], stringifyNativeJson((fixture.diagnostics as Array<Parameters<typeof errorRecord>[0]>).map(errorRecord)));
        report.comparisons.push({ name: sample.name, expected, actual, wire, calls: fixture.calls, rows, lookup, parentCacheDiagnostics: fixture.parentState(), diagnostics: fixture.diagnostics.map(errorRecord) });
      } finally { await fixture.close(); }
    });
    await runCase('an unclassified provider TypeError with status 400 stops before cleanup', async () => {
      const sample = input.deletions[0], expected = native!.results[input.permissions.length];
      const fixture = await openScenario(sample, expected, path.join(privateRoot, 'node-unclassified-argument'), {
        deleting: async () => { throw Object.assign(new TypeError('Controlled unclassified provider rejection.'), { status: 400 }); },
      });
      try {
        const rows = await fixture.database.rows('BaseItems'), before = await fixture.state(), source = await readFile(fixture.target.Path!);
        const actual = await observe(() => fixture.deleteDirect()); await fixture.drainEvents();
        assert.equal(actual.failure?.status, 400); assert.equal(actual.failure.Message, 'Controlled unclassified provider rejection.');
        assert.deepEqual(fixture.calls, [{ kind: 'delete', name: 'Supported', externalId: sample.externalId, pluginSignal: true, signalAborted: false }]);
        assert.deepEqual(fixture.providerConsumerCalls.map(({ id, externalId }) => ({ id, externalId })), [{ id: targetId, externalId: sample.externalId }]);
        assert.deepEqual(await fixture.state(), before); assert.deepEqual(await fixture.database.rows('BaseItems'), rows);
        assert.deepEqual(await readFile(fixture.target.Path!), source); await fixture.released();
        assert.deepEqual(fixture.diagnostics, [], stringifyNativeJson((fixture.diagnostics as Array<Parameters<typeof errorRecord>[0]>).map(errorRecord)));
        report.comparisons.push({ name: 'unclassified provider rejection', actual, calls: fixture.calls, rows,
          after: await fixture.state(), diagnostics: fixture.diagnostics.map(errorRecord), providerConsumerCalls: fixture.providerConsumerCalls });
      } finally { await fixture.close(); }
    });
    await runCase('the actual Channel deletion guard rejects an empty identity before provider calls', async () => {
      const sample = input.deletions[0], expected = native!.results[input.permissions.length];
      const fixture = await openScenario(sample, expected, path.join(privateRoot, 'node-empty-channel'));
      try {
        const rows = await fixture.database.rows('BaseItems'), before = await fixture.state(), channelId = fixture.target.ChannelId;
        let actual: Awaited<ReturnType<typeof observe>>;
        try { fixture.target.ChannelId = '0'.repeat(32); actual = await observe(() => fixture.channels.deleteItem(fixture.target)); }
        finally { fixture.target.ChannelId = channelId; }
        assert.equal(actual.failure?.status, 400); assert.equal(fixtureValue(actual, "failure", "code"), 'invalid-channel-argument');
        assert.equal(actual.failure.Message, "Guid can't be empty (Parameter 'id')");
        assert.deepEqual(fixture.calls, []); assert.deepEqual(await fixture.state(), before); assert.deepEqual(await fixture.database.rows('BaseItems'), rows);
        await fixture.released();
        assert.deepEqual(fixture.diagnostics, [], stringifyNativeJson((fixture.diagnostics as Array<Parameters<typeof errorRecord>[0]>).map(errorRecord)));
        report.comparisons.push({ name: 'empty Channel deletion identity', actual, calls: fixture.calls, rows,
          after: await fixture.state(), diagnostics: fixture.diagnostics.map(errorRecord), providerConsumerCalls: fixture.providerConsumerCalls });
      } finally { await fixture.close(); }
    });
    await runCase('explicitly disabled provider deletion does not acquire a closed Channel owner', async () => {
      const index = input.deletions.findIndex(value => value.deleteFromExternalProvider === false), sample = input.deletions[index];
      const expected = native!.results[input.permissions.length + index];
      const fixture = await openScenario(sample, expected, path.join(privateRoot, 'node-disabled-provider'));
      try {
        await fixture.channels.close(); fixture.metadata.cancel();
        compare(sample.name + ': closed inventory bypass', comparable(await observe(() => fixture.deleteDirect())), comparable((fixtureValue(expected, "action") as ReturnType<typeof import('./fixtures/channel-deletion/scenario.mts').comparable>)));
        await fixture.drainEvents();
        assert.deepEqual(fixture.calls.map(value => value.kind), ['external', 'persist', 'event']);
        assert.deepEqual(await fixture.state(), expected.after); await fixture.released(); assert.deepEqual(fixture.diagnostics, [], stringifyNativeJson((fixture.diagnostics as Array<Parameters<typeof errorRecord>[0]>).map(errorRecord)));
        report.comparisons.push({ name: 'disabled provider after close', calls: fixture.calls, after: await fixture.state(), diagnostics: fixture.diagnostics.map(errorRecord) });
      } finally { await fixture.close(); }
    });
    await runCase('selected CanDelete Items DTO keeps its admitted provider after close and metadata cancellation', async () => {
      const entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
      let fixture: Awaited<ReturnType<typeof openScenario>> | undefined, pending: ReturnType<NonNullable<typeof fixture>["http"]> | undefined, closing: Promise<void> | undefined, providerSignal;
      try {
        fixture = await openScenario(input.permissions[0], native!.results[0], path.join(privateRoot, 'node-held-dto'), {
          permission: async (_item: unknown, options: { signal: unknown }) => { providerSignal = options.signal; entered.resolve(); await proceed.promise; },
        });
        let admissions = 0; const admit = fixture.channels.admitOperation.bind(fixture.channels);
        fixture.channels.admitOperation = (...args) => { admissions++; return admit(...args); };
        pending = fixture.http(async (base, errors) => {
          const response = await fetch(base + '/Items?ids=' + targetId + '&fields=CanDelete&enableImages=false&enableUserData=false');
          return { status: response.status, json: await response.json(), errors };
        }, { userRequest: true });
        void pending.catch(() => {});
        await within(entered.promise, 'selected CanDelete actual Items DTO'); assert.equal(admissions, 1);
        let closed = false; closing = fixture.channels.close().then(() => { closed = true; }); fixture.metadata.cancel();
        await assert.rejects(fixture.channels.canDelete(fixture.target), { status: 503 }); assert.equal(admissions, 2);
        assert.equal(closed, false); assert.equal(providerSignal!.aborted, false);
        proceed.resolve(); const wire = await within(pending, 'admitted Items DTO'); await within(closing, 'Items DTO channel release');
        assert.equal((wire as Record<string, unknown>).status, 200); assert.equal((fixtureValue(wire, "json") as Record<string, unknown>).TotalRecordCount, 1); assert.equal(fixtureValue(wire, "json", "Items", "length"), 1);
        assert.equal(fixtureValue(wire, "json", "Items", 0, "Id"), targetId); assert.equal(fixtureValue(wire, "json", "Items", 0, "CanDelete"), true); assert.deepEqual((wire as Record<string, unknown>).errors, []);
        assert.deepEqual(fixture.calls.map(value => value.kind), ['canDelete']); assert.equal(closed, true);
        assert.deepEqual(await fixture.state(), native!.results[0].after); await fixture.released(); assert.deepEqual(fixture.diagnostics, [], stringifyNativeJson((fixture.diagnostics as Array<Parameters<typeof errorRecord>[0]>).map(errorRecord)));
        report.comparisons.push({ name: 'held selected CanDelete DTO', admissions, wire, calls: fixture.calls, closed, diagnostics: fixture.diagnostics.map(errorRecord) });
      } finally { proceed.resolve(); await Promise.allSettled([pending, closing]); await fixture?.close(); }
    });
    for (const abortRequest of [false, true]) await runCase('production HTTP permission and deletion share shutdown ownership: abort=' + abortRequest, async () => {
      const entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>(), aborted = new AbortController();
      let fixture: Awaited<ReturnType<typeof openScenario>> | undefined, pending: ReturnType<NonNullable<typeof fixture>["http"]> | undefined, closing: Promise<void> | undefined, providerSignal;
      try {
        const sample = input.permissions[0], expected = native!.results[0];
        fixture = await openScenario(sample, expected, path.join(privateRoot, 'node-held-' + abortRequest), {
          permission: async (_item: unknown, options: { signal: unknown }) => { providerSignal = options.signal; entered.resolve(); await proceed.promise; },
        });
        let admissions = 0; const admit = fixture.channels.admitOperation.bind(fixture.channels);
        fixture.channels.admitOperation = (...args) => { admissions++; return admit(...args); };
        pending = fixture.http(async (base) => {
          try { const response = await fetch(base + '/Items/' + targetId, { method: 'DELETE', signal: aborted.signal }); await response.text(); return { status: response.status }; }
          catch (error) { if (!abortRequest || !aborted.signal.aborted || failureProperty(error, 'name') !== 'AbortError') throw error; return { aborted: true }; }
        }, { userRequest: true });
        void pending.catch(() => {});
        await within(entered.promise, 'real HTTP provider permission'); assert.equal(admissions, 1);
        if (abortRequest) aborted.abort();
        let closed = false; closing = fixture.channels.close().then(() => { closed = true; }); fixture.metadata.cancel();
        await assert.rejects(fixture.channels.canDelete(fixture.target), { status: 503 }); assert.equal(admissions, 2);
        assert.equal(closed, false); assert.equal(providerSignal!.aborted, false, 'Transport/metadata cancellation is not provider deletion cancellation.');
        proceed.resolve(); const wire = await within(pending, 'HTTP owner and request drain'); await within(closing, 'channel operation drain');
        assert.deepEqual(wire, abortRequest ? { aborted: true } : { status: 204 });
        assert.deepEqual(fixture.calls.map(value => value.kind), ['canDelete', 'delete', 'external', 'persist', 'event']);
        assert.deepEqual(await fixture.state(), { source: true, internalMetadata: false, externalMetadata: false, row: false, cached: false });
        assert.equal(closed, true); await fixture.released(); assert.deepEqual(fixture.diagnostics, [], stringifyNativeJson((fixture.diagnostics as Array<Parameters<typeof errorRecord>[0]>).map(errorRecord)));
        report.comparisons.push({ name: 'held HTTP abort=' + abortRequest, admissions, wire, calls: fixture.calls, closed, diagnostics: fixture.diagnostics.map(errorRecord) });
      } finally { proceed.resolve(); await Promise.allSettled([pending, closing]); await fixture?.close(); }
    });
    assert.deepEqual(report.hardFailures, [], stringifyNativeJson(report.hardFailures)); assert.deepEqual(report.differences, [], stringifyNativeJson(report.differences)); report.componentAcceptance = true;
  } catch (error) { failure = error; throw error; }
  finally {
    report.failure = failure ? errorRecord(failure) : null;
    const cleanup = [];
    try { await current?.finish(); report.cleanup.referenceVerified = true; } catch (error) { cleanup.push(error); }
    try { await removeOwned(output, privateRoot); report.cleanup.private = true; } catch (error) { cleanup.push(error); }
    if (cleanup.length) { report.componentAcceptance = false; report.cleanup.errors = (cleanup as Array<Parameters<typeof errorRecord>[0]>).map(errorRecord); }
    try { await writeFile(path.join(output, 'comparison.json'), JSON.stringify(report, (_key, value) => typeof value === 'bigint' ? JSON.rawJSON(value.toString()) : value, 2)); } catch (error) { cleanup.push(error); }
    if (cleanup.length) throw new AggregateError(failure ? [failure, ...cleanup] : cleanup, ((failureProperty(failure, 'message') ?? 'Channel deletion component cleanup failed.') as string), failure ? { cause: failure } : undefined);
  }
});
