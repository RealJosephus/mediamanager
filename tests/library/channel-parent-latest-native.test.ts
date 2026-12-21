import { fixtureField } from '../helpers/required-fixture.ts';
import { observationVariants } from '../helpers/observation-variants.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';



import type { ObservationVariants } from '../helpers/observation-variants.ts';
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
import { makeInput } from './fixtures/channel-parent-latest/input.mts';
import { comparable, errorRecord, hash, openScenario, removeOwned, type NativeChannelCase } from './fixtures/channel-parent-latest/scenario.mts';
import { projectChannelAction, projectChannelEntitySummaries } from '../helpers/channel-observation-projection.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance', 'postgres'];
const enabled = process.env.MEDIAMANAGER_JELLYFIN_DLL && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE && process.env.MEDIAMANAGER_TEST_POSTGRES;
const id = (value: unknown) => String(value).replaceAll('-', '').toLowerCase();
const userData = (rows: Array<{ ItemId: unknown; UserId: unknown; CustomDataKey: unknown; Played: unknown; PlayCount: unknown; PlaybackPositionTicks: string | number | bigint | boolean }>) => rows.map((row) => ({ ItemId: id(row.ItemId), UserId: id(row.UserId), CustomDataKey: row.CustomDataKey,
  Played: row.Played, PlayCount: row.PlayCount, PlaybackPositionTicks: BigInt(row.PlaybackPositionTicks) }))
  .sort((left, right) => (left.ItemId + left.CustomDataKey).localeCompare(right.ItemId + right.CustomDataKey));
const providerReads = (calls: Array<{ kind: string; canBeCanceled?: boolean }>) => calls.filter((call) => call.kind === 'items').map(({ canBeCanceled, ...read }) => read);

test('Channel parent Items/Latest matches current Native refresh, user filtering, bounded grouping and public DTOs', {
  skip: !enabled, timeout: 900000,
}, async t => {
  const output = path.join(validationOutputRoot(), 'channel-parent-latest-' + randomUUID());
  const privateRoot = path.join(output, 'private'); await mkdir(privateRoot, { recursive: true });
  const input = makeInput(), bytes = Buffer.from(JSON.stringify(input));
  assert.equal(input.cases.slice(0, 4).reduce((count, sample) => count + sample.steps.length, 0), 32);
  assert.equal(input.cases[4].steps.length, 14);
  const inputFile = path.join(output, 'input.json'); await writeFile(inputFile, bytes);
  const initialReport = { comparisons: [] as { name: string; observations: unknown; expected: { name: string; steps: Array<{ action: unknown; }>; root: string; } }[], differences: [] as Array<{ name: string; actual: unknown; expected: unknown; error: ReturnType<typeof errorRecord> }>, failures: [] as Array<{ name: string; error: { type: unknown; status: {}; Message: unknown; StackTrace: unknown; }; }>, cleanup: {} as { referenceVerified?: boolean; private?: boolean; errors?: unknown }, componentAcceptance: false,
    phaseAcceptance: false, releaseAcceptance: false,
    scope: 'Actual UserLibraryController and UserViewManager Channel-parent Latest, ChannelManager refresh, SQLite repository/EF and DtoService versus Node HTTP and PostgreSQL. Controlled provider payloads, metadata execution and user-data setup. No Native MVC binding, media execution or complete instance migration claim.' };
  const report: typeof initialReport & { preparation?: unknown; sourceBindings?: Array<{ path: string; sha256: string; }>; failure?: unknown } = initialReport;
  let current: Awaited<ReturnType<typeof currentNativeReference>> | undefined, failure;
  const compare = (name: string, actual: unknown, expected: unknown) => {
    try { assert.deepEqual(actual, expected, name); }
    catch (error) { report.differences.push({ name, actual, expected, error: errorRecord((error as { nativeException: unknown; name: unknown; status: unknown; statusCode: unknown; message: unknown; stack: unknown; })) }); }
  };
  try {
    current = await currentNativeReference(); report.preparation = current.preparation;
    report.sourceBindings = await current.sourceBindings(['src/Jellyfin.LiveTv/Channels/ChannelManager.cs',
      'Emby.Server.Implementations/Library/UserViewManager.cs', 'Jellyfin.Api/Controllers/UserLibraryController.cs',
      'Emby.Server.Implementations/Library/LibraryManager.cs', 'Emby.Server.Implementations/Dto/DtoService.cs',
      'Jellyfin.Server.Implementations/Item/BaseItemRepository.Querying.cs', 'Jellyfin.Server.Implementations/Item/BaseItemRepository.QueryBuilding.cs',
      'Jellyfin.Server.Implementations/Item/BaseItemMapper.cs', 'MediaBrowser.Controller/Channels/ChannelItemInfo.cs', 'Jellyfin.Api/Helpers/RequestHelpers.cs',
      'MediaBrowser.Controller/Entities/Audio/Audio.cs', 'MediaBrowser.Controller/Entities/Audio/MusicAlbum.cs',
      'MediaBrowser.Controller/Entities/TV/Episode.cs', 'MediaBrowser.Controller/Entities/TV/Series.cs',
      'MediaBrowser.Controller/Entities/BaseItem.cs', 'MediaBrowser.Controller/Entities/InternalItemsQuery.cs']);
    const receipt = await recordOracle({ project: 'tests/library/fixtures/channel-parent-latest/current/Oracle.csproj',
      output: path.join(output, 'native'), args: [inputFile, '{output}/native.json', path.join(privateRoot, 'native')] });
    assert.equal(receipt.passed, true);
    const nativeBytes = await readFile(path.join(output, 'native/native.json')), native = parseLosslessJson(nativeBytes.toString()) as { inputSha256: string; assemblies: unknown; sqliteNative: unknown; results: NativeChannelCase[]; [key: string]: unknown };
    assert.equal(native!.inputSha256, hash(bytes));
    assert.equal(receipt.outputs.find(value => path.basename(value.filename) === 'native.json')!.sha256, hash(nativeBytes));
    for (const field of ['actualChannelManager', 'actualUserViewManager', 'actualRepositoryAndTypedMapper', 'actualEfPersistence',
      'actualRawSqliteBeforeRows', 'actualDtoService', 'actualControllerActions']) assert.equal(native![field], true);
    for (const assembly of [...(native!.assemblies as unknown[]), native!.sqliteNative]) assert.equal(hash(await readFile((fixtureValue(assembly, "filename") as Parameters<typeof readFile>[0]))), fixtureValue(assembly, "sha256"));
    for (const [index, sample] of input.cases.entries()) await t.test(sample.name, { timeout: 240000 }, async () => {
      const expected = native!.results[index]; assert.equal(expected.name, sample.name); assert.equal(expected.steps.length, sample.steps.length);
      let fixture: Awaited<ReturnType<typeof openScenario>> | undefined;
      try {
        fixture = await openScenario(sample, expected, path.join(privateRoot, 'node-' + index));
        const observations: Array<{ calls: Array<{ FolderId: string }> | unknown[] }> = [];
        report.comparisons.push({ name: sample.name, observations, expected });
        for (const [stepIndex, step] of sample.steps.entries()) {
          const original = expected.steps[stepIndex];
          assert.equal((original.action as Record<string, unknown>).failure, undefined, 'The actual Native consumer must complete: ' + stringifyNativeJson(original.action));
          const actual = await fixture.step(step);
          observations.push(actual);
          const restrictedContainer = step.name === 'persisted grouped series skips a second visibility pass';
          // Keep the Native grouped observation and use its ungrouped response
          // under the same policy for the two individually visible episodes.
          const publicReference = restrictedContainer ? expected.steps[stepIndex + 1].action : original.action;
          if (restrictedContainer) {
            assert.equal(observationVariants(sample.steps[stepIndex + 1]).name, 'persisted allowed tags retain two ungrouped episodes');
            assert.deepEqual((fixtureValue(original.action, "value") as Array<Record<string, unknown>>)[0].Tags, ['BlockedContainer']);
          }
          if (step.name === 'explicit parent remains selected without enabled channels') {
            // Native still resolves an explicit disabled parent. The host must
            // deny it before any provider access and restore normal reads later.
            assert.equal(observationVariants(sample.steps[stepIndex + 2]).name, 'channel permission restored');
            assert.deepEqual(original.action, expected.steps[stepIndex + 2].action);
            assert.equal(fixtureValue(original.action, 'value', 'length'), 1);
            assert.deepEqual(actual.action, { value: [] });
            assert.deepEqual(actual.calls, observations[stepIndex - 1].calls);
          } else compare(sample.name + ':' + stepIndex + ': public result', projectChannelAction(comparable(actual.action), fixture.root),
            projectChannelAction(comparable(publicReference!), expected.root));
          compare(sample.name + ':' + stepIndex + ': persisted music/video/channel values', projectChannelEntitySummaries((actual.persisted as { Path: string; }[]), fixture.root), projectChannelEntitySummaries((fixtureValue(original, "persisted") as Array<{ Path: string; }>), expected.root));
          compare(sample.name + ':' + stepIndex + ': provider reads', providerReads((actual.calls as Array<{ kind: string; }>)), providerReads((fixtureValue(original, "calls") as Array<{ kind: string; }>)));
          compare(sample.name + ':' + stepIndex + ': persisted user state', userData(actual.userData), userData((fixtureValue(original, "userData") as Array<{ ItemId: unknown; UserId: unknown; CustomDataKey: unknown; Played: unknown; PlayCount: unknown; PlaybackPositionTicks: string | number | bigint | boolean; }>)));
          if (step.kind === 'parent-latest') {
            assert.equal(fixtureField((actual).wire, "status"), 200);
            assert.match((fixtureValue(actual, "wire", "contentType") as string), /^application\/json\b/u);
            assert.deepEqual(fixtureValue(actual, "wire", "diagnostics"), []);
          }
          const storedId = (externalId: "album" | "typed-album" | string | "typed-episode-one" | "typed-episode-two") => (fixtureValue(original, "persisted") as Array<Record<string, unknown>>).find((value) => value.ExternalId === externalId)?.Id;
          if (step.name === 'single audio returns its channel album DTO' || step.name === 'persisted single audio returns its channel album DTO') {
            assert.equal(fixtureValue(original.action, "value", "length"), 1); assert.equal((fixtureValue(original.action, "value") as Array<Record<string, unknown>>)[0].Type, 'ChannelFolderItem');
            assert.equal((fixtureValue(original.action, "value") as Array<Record<string, unknown>>)[0].Id, storedId(sample.persistedItems ? 'typed-album' : 'album'));
            assert.equal((fixtureValue(original.action, "value") as Array<Record<string, unknown>>)[0].ChildCount, 1);
          }
          if (step.name === 'two audio tracks count within candidate cap' || step.name === 'persisted audio group counts both candidates') {
            assert.equal(fixtureValue(original.action, "value", "length"), 1); assert.equal((fixtureValue(original.action, "value") as Array<Record<string, unknown>>)[0].Type, 'ChannelFolderItem');
            assert.equal((fixtureValue(original.action, "value") as Array<Record<string, unknown>>)[0].Id, storedId(sample.persistedItems ? 'typed-album' : 'album'));
            assert.equal((fixtureValue(original.action, "value") as Array<Record<string, unknown>>)[0].ChildCount, 2);
          }
          if (step.name === 'unpopulated episode identities retain one leaf' || step.name === 'allowed episode tags retain the collapsed leaf') {
            assert.equal(fixtureValue(original.action, "value", "length"), 1); assert.equal((fixtureValue(original.action, "value") as Array<Record<string, unknown>>)[0].Type, 'Episode');
            assert.equal((fixtureValue(original.action, "value") as Array<Record<string, unknown>>)[0].Id, storedId('episode-one'));
          }
          if (step.name === 'persisted distinct episodes return their series' || step.name === 'persisted grouped series skips a second visibility pass') {
            assert.equal(fixtureValue(original.action, "value", "length"), 1); assert.equal((fixtureValue(original.action, "value") as Array<Record<string, unknown>>)[0].Type, 'Series');
            assert.equal((fixtureValue(original.action, "value") as Array<Record<string, unknown>>)[0].Id, storedId('typed-series'));
            assert.equal((fixtureValue(original.action, "value") as Array<Record<string, unknown>>)[0].ChildCount, 2);
          }
          if (step.name === 'persisted audio remains two leaves without grouping' || step.name === 'persisted episodes remain two leaves without grouping') {
            const audio = step.query.IncludeItemTypes?.[0] === 'Audio', prefix = audio ? 'typed-song-' : 'typed-episode-';
            assert.deepEqual((fixtureValue(original.action, "value") as Array<Record<string, unknown>>).map((value) => ({ Id: value.Id, Type: value.Type })),
              ['one', 'two'].map(suffix => ({ Id: storedId(prefix + suffix), Type: audio ? 'Audio' : 'Episode' })));
          }
          if (['persisted single episode remains a leaf', 'persisted unplayed episode remains a leaf', 'persisted played episode remains a leaf'].includes(step.name ?? '')) {
            assert.equal(fixtureValue(original.action, "value", "length"), 1); assert.equal((fixtureValue(original.action, "value") as Array<Record<string, unknown>>)[0].Type, 'Episode');
            assert.equal((fixtureValue(original.action, "value") as Array<Record<string, unknown>>)[0].Id, storedId(fixtureValue((step as ObservationVariants<typeof step>).query, "IsPlayed") ? 'typed-episode-two' : 'typed-episode-one'));
          }
          if (['zero limit', 'folder type cannot evade IsFolder false', 'blocked channel series tags also block episodes',
            'blocked persisted series tags block its episodes', 'no latest marker', 'no installed provider'].includes(step.name ?? ''))
            assert.deepEqual((original.action as Record<string, unknown>).value, []);
        }
        assert.ok(observations.every(value => value.calls.every(call => fixtureValue(call, "FolderId") !== 'unrefreshed-deep')),
          'Latest refresh must stop after the actual root and its immediate folders.');
        assert.deepEqual(fixture.diagnostics, [], stringifyNativeJson((fixture.diagnostics as Array<Parameters<typeof errorRecord>[0]>).map(errorRecord)));
      } catch (error) { report.failures.push({ name: sample.name, error: errorRecord((error as { nativeException: unknown; name: unknown; status: unknown; statusCode: unknown; message: unknown; stack: unknown; })) }); throw error; }
      finally { await fixture?.close(); }
    });
    assert.deepEqual(report.failures, [], stringifyNativeJson(report.failures));
    assert.deepEqual(report.differences, [], stringifyNativeJson(report.differences)); report.componentAcceptance = true;
  } catch (error) { failure = error; throw error; }
  finally {
    report.failure = failure ? errorRecord((failure as { nativeException: unknown; name: unknown; status: unknown; statusCode: unknown; message: unknown; stack: unknown; })) : null; const errors = [];
    try { await current?.finish(); report.cleanup.referenceVerified = true; } catch (error) { errors.push(error); }
    try { await removeOwned(output, privateRoot); report.cleanup.private = true; } catch (error) { errors.push(error); }
    if (errors.length) { report.componentAcceptance = false; report.cleanup.errors = (errors as Array<Parameters<typeof errorRecord>[0]>).map(errorRecord); }
    try { await writeFile(path.join(output, 'comparison.json'), JSON.stringify(report,
      (_key, value) => typeof value === 'bigint' ? JSON.rawJSON(String(value)) : value, 2)); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(failure ? [failure, ...errors] : errors,
      ((failureProperty(failure, 'message') ?? 'Channel parent Latest cleanup failed.') as string), failure ? { cause: failure } : undefined);
  }
});
