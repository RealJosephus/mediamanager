import { fixtureArray, fixtureObject, fixtureRows, fixtureString, fixtureValue } from '../helpers/required-fixture.ts';


import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { makeInput } from './fixtures/channel-items/input.mts';
import { cacheObservation, comparable, errorRecord, hash, openScenario, removeOwned, within } from './fixtures/channel-items/scenario.mts';
import { projectChannelAction, projectChannelEntitySummaries } from '../helpers/channel-observation-projection.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance', 'postgres'];
const enabled = process.env.MEDIAMANAGER_JELLYFIN_DLL && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE && process.env.MEDIAMANAGER_TEST_POSTGRES;
test('actual Channel Items and Latest preserve cache, repository selection and sequential effects', { skip: !enabled, timeout: 900000 }, async t => {
  const output = path.join(validationOutputRoot(), 'channel-items-' + randomUUID());
  const privateRoot = path.join(output, 'private'); await mkdir(privateRoot, { recursive: true });
  const input = makeInput();
  // Keep the original Native observations. Also run the same providers through
  // a complete refresh before paging, or a cache miss on retry after failure.
  const controls = input.cases.filter(sample => sample.control).map(sample => {
    const steps = [...sample.steps];
    if (sample.control === 'full-refresh') steps.splice(2, 0, steps[0]);
    else steps.splice(1, 0, { kind: 'expire' });
    return { ...sample, name: sample.name + ' control', steps };
  });
  const bytes = Buffer.from(JSON.stringify({ ...input, cases: [...input.cases, ...controls] }));
  const inputFile = path.join(output, 'input.json'); await writeFile(inputFile, bytes);
  const initialReport = { comparisons: [] as Array<{ name: string; observations: unknown; expected: unknown } | { name: string; result: unknown; channelsClosed: unknown; libraryClosed: unknown }>, differences: [] as Array<{ name: string; actual: unknown; expected: unknown; error: ReturnType<typeof errorRecord> }>, hardFailures: [] as Array<{ name: string; error: { type: unknown; status: {}; Message: unknown; StackTrace: unknown; }; }>, cleanup: {} as { referenceVerified?: boolean; private?: boolean; errors?: unknown }, componentAcceptance: false, phaseAcceptance: false, releaseAcceptance: false,
    boundary: { native: ['actual ChannelManager cache/materializer/Items/Latest', 'actual LibraryManager', 'actual EF SQLite repository/typed mapper', 'actual DtoService'],
      node: ['PluginHost/SDK', 'real PostgreSQL selections/temporary snapshots', 'ItemCreationService/repository updates/deletion', 'typed DTO/source cache'],
      controlled: ['provider responses', 'metadata RefreshSingleItem and QueueRefresh execution', 'readonly user data'],
      excluded: ['full native MVC/production SQLite migration', 'metadata probe/image execution', 'media stream open', 'recording', 'encoding'] } };
  const report: typeof initialReport & { preparation?: unknown; sourceBindings?: Array<{ path: string; sha256: string; }>; failure?: unknown } = initialReport;
  let current: Awaited<ReturnType<typeof currentNativeReference>> | undefined, failure;
  const compare = (name: string, actual: unknown, expected: unknown) => { try { assert.deepEqual(actual, expected, name); } catch (error) { report.differences.push({ name, actual, expected, error: errorRecord((error as Parameters<typeof errorRecord>[0])) }); } };
  const run = (name: string, work: () => Promise<void>) => t.test(name, { timeout: 180000 }, async () => { try { await work(); } catch (error) { report.hardFailures.push({ name, error: errorRecord((error as Parameters<typeof errorRecord>[0])) }); throw error; } });
  try {
    current = await currentNativeReference(); report.preparation = current.preparation;
    report.sourceBindings = await current.sourceBindings(['src/Jellyfin.LiveTv/Channels/ChannelManager.cs', 'Jellyfin.Api/Controllers/ChannelsController.cs',
      'MediaBrowser.Controller/Channels/ChannelItemInfo.cs', 'MediaBrowser.Controller/Channels/ChannelItemResult.cs', 'MediaBrowser.Controller/Channels/IHasCacheKey.cs',
      'MediaBrowser.Controller/Channels/ISupportsLatestMedia.cs', 'MediaBrowser.Controller/Channels/ISupportsMediaProbe.cs',
      'Emby.Server.Implementations/Library/LibraryManager.cs', 'Emby.Server.Implementations/Dto/DtoService.cs',
      'Jellyfin.Server.Implementations/Item/BaseItemRepository.Querying.cs', 'Jellyfin.Server.Implementations/Item/BaseItemRepository.QueryBuilding.cs',
      'Jellyfin.Server.Implementations/Item/BaseItemMapper.cs', 'MediaBrowser.Controller/Entities/BaseItem.cs', 'Jellyfin.Api/Helpers/RequestHelpers.cs',
      'src/Jellyfin.Extensions/ReadOnlyListExtension.cs']);
    const receipt = await recordOracle({ project: 'tests/library/fixtures/channel-items/Oracle.csproj', output: path.join(output, 'native'),
      args: [inputFile, '{output}/native.json', path.join(privateRoot, 'native')] }); assert.equal(receipt.passed, true);
    const nativeBytes = await readFile(path.join(output, 'native/native.json')), native = parseLosslessJson(nativeBytes.toString());
    assert.equal((native! as Record<string, unknown>).inputSha256, hash(bytes)); assert.equal(receipt.outputs.find(value => path.basename(value.filename) === 'native.json')!.sha256, hash(nativeBytes));
    for (const field of ['actualChannelManager', 'actualRepositoryAndTypedMapper', 'actualEfPersistence', 'actualRawSqliteBeforeRows', 'actualDtoService', 'actualControllerActions']) assert.equal(fixtureValue(native, field), true, field);
    assert.equal((native! as Record<string, unknown>).mediaExecutionStarted, false); assert.equal((fixtureValue(native!, "sqliteNative") as Record<string, unknown>).explicitResolver, true);
    for (const assembly of [...fixtureArray(native, 'assemblies'), fixtureValue(native, 'sqliteNative')]) {
      assert.equal(hash(await readFile(fixtureString(assembly, 'filename'))), fixtureValue(assembly, 'sha256'));
    }
    for (const [index, sample] of input.cases.entries()) await run(sample.name, async () => {
      const expected = (fixtureValue(native!, "results") as unknown[])[index]; assert.equal(fixtureValue(expected, "name"), sample.name); assert.equal(fixtureValue(expected, "steps", "length"), sample.steps.length);
      const control = sample.control ? fixtureRows(native, 'results').find(row => row.name === sample.name + ' control') : undefined;
      if (sample.control) {
        assert.ok(control);
        assert.equal(fixtureArray(control, 'steps').length, sample.steps.length + 1);
        if (sample.control === 'retry') assert.equal(fixtureValue(control, 'steps', 1, 'action', 'value'), true);
        else assert.equal(fixtureValue(control, 'steps', 2, 'action', 'value', 'TotalRecordCount'), 1);
      }
      const fixture = await openScenario(sample, (expected as Parameters<typeof openScenario>[1]), path.join(privateRoot, 'node-' + index));
      try {
        const observations = [];
        for (const [stepIndex, step] of sample.steps.entries()) {
          const nativeStep = fixtureRows(expected, 'steps')[stepIndex];
          const nativeAction = fixtureObject(nativeStep, 'action');
          const recordedFailure = fixtureValue(nativeAction, 'failure');
          if (fixtureValue(step, "failure")) assert.equal(fixtureValue(recordedFailure ?? {}, 'status'), fixtureValue(step, "failure"), 'The actual native error must occur at the declared input.');
          else assert.equal(recordedFailure, undefined, 'Every declared native success must execute its real dependencies: ' + stringifyNativeJson(nativeAction));
          if (sample.name === 'Latest presentation grouping requires a user' && step.kind === 'latest') assert.equal(fixtureArray(nativeAction, 'value', 'Items').length, fixtureValue(step, 'user') ? 1 : 2);
          if (sample.name === 'empty Latest channel filter retains the native all-library query') {
            const items = fixtureRows(nativeAction, 'value', 'Items');
            assert.equal(items.length, 2); assert.ok(items.some(item => item.Name === 'Retained ordinary media'));
          }
          const actual = await fixture.step(step);
          const retry = sample.control === 'retry';
          const refreshed = sample.control === 'full-refresh' && stepIndex >= 2;
          const useControl = refreshed || (retry && stepIndex === 1);
          const reference = useControl ? control! : expected;
          const referenceStep = useControl ? fixtureRows(control, 'steps')[stepIndex + 1] : nativeStep;
          const referenceAction = fixtureObject(referenceStep, 'action');
          if (refreshed) {
            assert.equal(fixtureValue(nativeAction, 'value', 'TotalRecordCount'), 2);
            assert.equal(fixtureValue(referenceAction, 'value', 'TotalRecordCount'), 1);
          }
          if (retry) {
            assert.equal(fixtureValue(referenceAction, 'failure', 'status'), 500);
            assert.equal(fixtureArray(nativeStep, 'cacheFiles').length, 1);
            assert.deepEqual(actual.cacheFiles, []);
          }
          compare(sample.name + ':' + stepIndex + ': actual action', projectChannelAction(comparable(actual.action), fixture.root), projectChannelAction(comparable(referenceAction), fixtureString(reference, 'root')));
          for (const field of (['persisted', 'warm'] as const)) compare(sample.name + ':' + stepIndex + ': ' + field,
            projectChannelEntitySummaries((actual[field] as { Path: string; }[]), fixture.root), projectChannelEntitySummaries(fixtureRows(referenceStep, field), fixtureString(reference, 'root')));
          for (const field of (['calls', 'queue'] as const)) compare(sample.name + ':' + stepIndex + ': ' + field, actual[field], (retry ? referenceStep : nativeStep)[field]);
          for (const field of (['cacheFiles', 'mediaFiles'] as const)) compare(sample.name + ':' + stepIndex + ': ' + field,
            cacheObservation(actual[field]), retry && field === 'cacheFiles' ? [] : cacheObservation(fixtureRows(referenceStep, field) as Parameters<typeof cacheObservation>[0]));
          if (step.kind === 'items' || step.kind === 'latest') {
            assert.ok(actual.calls.filter(value => (value as Record<string, unknown>).kind === 'items').every(value => (value as Record<string, unknown>).SortBy === null && (value as Record<string, unknown>).SortDescending === false && (value as Record<string, unknown>).StartIndex === null && (value as Record<string, unknown>).Limit === null));
          }
          await fixture.released(); observations.push(actual);
        }
        assert.deepEqual(fixture.diagnostics, [], stringifyNativeJson((fixture.diagnostics as Array<Parameters<typeof errorRecord>[0]>).map(errorRecord)));
        report.comparisons.push({ name: sample.name, observations, expected });
      } finally { await fixture.close(); }
    });
    await run('already admitted Items holds Library and Channel during provider await', async () => {
      const entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>(); let fixture: Awaited<ReturnType<typeof openScenario>> | undefined, pending: ReturnType<NonNullable<typeof fixture>["step"]> | undefined, channelsClosing: Promise<void> | undefined, libraryClosing: Promise<void> | undefined;
      try {
        fixture = await openScenario(input.cases[0], ((fixtureValue(native!, "results") as unknown[])[0] as Parameters<typeof openScenario>[1]), path.join(privateRoot, 'held'), { fetching: async () => { entered.resolve(); await proceed.promise; } });
        pending = fixture.step(input.cases[0].steps[0]); void pending.catch(() => {});
        await within(entered.promise, 'actual installed provider callback');
        let channelsClosed = false, libraryClosed = false;
        channelsClosing = fixture.channels.close().then(() => { channelsClosed = true; });
        libraryClosing = fixture.library.close().then(() => { libraryClosed = true; }); fixture.metadata.cancel();
        await assert.rejects(fixture.channels.getChannelItems({}), { status: 503 });
        assert.equal(channelsClosed, false); assert.equal(libraryClosed, false);
        proceed.resolve(); const result = await within(pending, 'admitted SQL/materializer result');
        assert.equal(result.action.failure, undefined); assert.equal((fixtureValue(result.action.value, "Items") as unknown[]).length, 5);
        await within(Promise.all([channelsClosing, libraryClosing]), 'both admitted operation owners');
        assert.equal(channelsClosed, true); assert.equal(libraryClosed, true); assert.deepEqual(fixture.diagnostics, []);
        report.comparisons.push({ name: 'held Channel and Library ownership', result, channelsClosed, libraryClosed });
      } finally { proceed.resolve(); await Promise.allSettled([pending, channelsClosing, libraryClosing]); await fixture?.close(); }
    });
    assert.deepEqual(report.hardFailures, [], stringifyNativeJson(report.hardFailures)); assert.deepEqual(report.differences, [], stringifyNativeJson(report.differences)); report.componentAcceptance = true;
  } catch (error) { failure = error; throw error; }
  finally {
    report.failure = failure ? errorRecord((failure as Parameters<typeof errorRecord>[0])) : null; const errors = [];
    try { await current?.finish(); report.cleanup.referenceVerified = true; } catch (error) { errors.push(error); }
    try { await removeOwned(output, privateRoot); report.cleanup.private = true; } catch (error) { errors.push(error); }
    if (errors.length) { report.componentAcceptance = false; report.cleanup.errors = (errors as Array<Parameters<typeof errorRecord>[0]>).map(errorRecord); }
    try { await writeFile(path.join(output, 'comparison.json'), JSON.stringify(report, (_key, value) => typeof value === 'bigint' ? JSON.rawJSON(String(value)) : value, 2)); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(failure ? [failure, ...errors] : errors, ((failureProperty(failure, 'message') ?? 'Channel Items cleanup failed.') as string), failure ? { cause: failure } : undefined);
  }
});
