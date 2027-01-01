import { fixtureObject, fixtureRows, fixtureString, fixtureValue } from '../helpers/required-fixture.ts';


import type { BinaryLike } from 'node:crypto';
import type { ObservationVariants } from '../helpers/observation-variants.ts';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestRow } from '../database/postgres-fixture.ts';
import { quoteIdentifier as q } from '../../src/database/model.js';
import { DomainStore } from '../../src/database/domain-store.js';
import { initializeLiveTvState } from '../../src/database/live-tv-state-import.js';
import { decodeLiveTvDocument, liveTvStateKey } from '../../src/library/live-tv-state.js';
import { planSeriesEpisodes, type RecordingEpisode, type RecordingProgram, type RecordingSeries } from '../../src/library/live-tv-series-schedule.js';
import { readXmlTvPrograms } from '../../plugins/xmltv/reader.js';
import { xmlTvProgramInfo } from '../../plugins/xmltv/provider.js';
import { LiveTvTimersService } from '../../src/library/live-tv-timers-service.js';
import { idKey, libraryError } from '../../src/library/records.js';
import { md5Guid, lowerInvariant } from '../../src/core/identity.js';
import { parseLosslessJson, stringifyNativeJson, type LosslessJsonValue } from '../../src/core/json.js';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];
const sourceFile = new URL('./fixtures/live-tv-timers/input.json', import.meta.url);
const hash = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
const identity = (value: string) => md5Guid(lowerInvariant('Emby' + value + '4'));
const wire = (value: unknown) => parseLosslessJson(stringifyNativeJson(value)!);
type TimerCase = typeof import('./fixtures/live-tv-timers/input.json')['cases'][number];
type TimerInput = { cases: Array<Omit<TimerCase, 'timers' | 'seriesTimers'> & { timers: LosslessJsonValue; seriesTimers: LosslessJsonValue }> };

function seriesClocks() {
  const xml = `<tv><channel id="east"><display-name>East</display-name></channel>
    <programme channel="east" start="20270307203000 -0500" stop="20270307210000 -0500"><title>Weekly</title></programme>
    <programme channel="east" start="20270314203000 -0400" stop="20270314210000 -0400"><title>Weekly</title></programme>
    <programme channel="east" start="20271107013000 -0400" stop="20271107014500 -0400"><title>Overnight</title></programme>
    <programme channel="east" start="20271107013000 -0500" stop="20271107014500 -0500"><title>Overnight</title></programme>
    <programme channel="east" start="20271108185600 -0500" stop="20271108190000 -0500"><title>Evening</title></programme>
    <programme channel="east" start="20271108190200 -0500" stop="20271108193000 -0500"><title>Evening</title></programme></tv>`;
  const guide = readXmlTvPrograms(xml, { channelId: 'east', startDateUtc: '2027-01-01T00:00:00Z', endDateUtc: '2028-01-01T00:00:00Z' })
    .map(row => {
      const { Id, StartDate, EndDate, Name, ChannelId } = xmlTvProgramInfo(row);
      return { ProgramId: Id, StartDate, EndDate, Name, ChannelId };
    });
  assert.deepEqual(guide.map(row => row.StartDate), ['2027-03-08T01:30:00.0000000Z', '2027-03-15T00:30:00.0000000Z',
    '2027-11-07T05:30:00.0000000Z', '2027-11-07T06:30:00.0000000Z', '2027-11-08T23:56:00.0000000Z', '2027-11-09T00:02:00.0000000Z']);
  assert.equal(new Set(guide.map(row => row.ProgramId)).size, guide.length);
  const edges = ['11:50:00.0000000', '11:50:00.0000001', '12:09:59.9999999', '12:10:00.0000000'].map(time =>
    ({ ProgramId: time, StartDate: '2027-11-08T' + time + 'Z' }));
  return [
    { name: 'spring', start: guide[0].StartDate, programs: guide.slice(0, 2), fixed: ['New', 'Cancelled'] },
    { name: 'fall', start: guide[2].StartDate, programs: guide.slice(2, 4), fixed: ['New', 'Cancelled'] },
    { name: 'midnight', start: guide[4].StartDate, programs: guide.slice(4), fixed: ['New', 'Cancelled'] },
    { name: 'ticks', start: '2027-11-08T12:00:00Z', programs: edges, fixed: ['Cancelled', 'New', 'New', 'Cancelled'] },
  ];
}

async function seriesDecisions(rule: RecordingSeries, programs: RecordingProgram[]) {
  const options = { isActive: () => false, deleteInvalid: true, now: Date.parse('2027-01-01T00:00:00Z') };
  const visit = (accept: (episode: RecordingEpisode) => void) => {
    for (const program of programs) accept({ program, inLibrary: false, channelHd: false });
  };
  const plan = await planSeriesEpisodes(rule, [], visit, options);
  assert.equal(plan.events.length, plan.append.filter(timer => timer.Status === 'New').length);
  assert.equal(new Set(plan.append.map(timer => timer.Id)).size, programs.length);
  const saved = decodeLiveTvDocument('timers', JSON.stringify(plan.append));
  assert.equal(saved.issue, null);
  const refreshed = await planSeriesEpisodes(rule, saved.entries, visit, options);
  assert.deepEqual(refreshed.append, []);
  assert.deepEqual(refreshed.events, []);
  assert.deepEqual(saved.entries.map(timer => [timer?.Id, timer?.Status]), plan.append.map(timer => [timer.Id, timer.Status]));
  return plan.append.map(timer => timer.Status);
}

test('XMLTV repeat hours survive refresh and weekday selection follows UTC across midnight and DST', async () => {
  const [spring, fall, midnight] = seriesClocks();
  const rule = { Id: 'selected-days', RecordAnyTime: true, RecordAnyChannel: true };
  assert.deepEqual(await seriesDecisions({ ...rule, Days: ['Monday'] }, spring.programs), ['New', 'New']);
  assert.deepEqual(await seriesDecisions({ ...rule, Days: ['Sunday'] }, spring.programs), ['Cancelled', 'Cancelled']);
  assert.deepEqual(await seriesDecisions({ ...rule, Days: ['Sunday'] }, fall.programs), ['New', 'New']);
  assert.deepEqual(await seriesDecisions({ ...rule, Days: ['Monday'] }, midnight.programs), ['New', 'Cancelled']);
  assert.deepEqual(await seriesDecisions({ ...rule, Days: ['Tuesday'] }, midnight.programs), ['Cancelled', 'New']);
});

test('saved timer SQL, DTOs, complete series evaluation and defaults match actual native components', {
  skip: !process.env.MEDIAMANAGER_JELLYFIN_DLL || !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 240000,
}, async () => {
  const sourceBytes = await readFile(sourceFile), input: TimerInput = JSON.parse(sourceBytes.toString('utf8'));
  const output = path.join(validationOutputRoot(), 'live-tv-timers-' + randomUUID());
  await mkdir(output);
  input.cases.push({ name: 'multiple-pages', timers: Array.from({ length: 131 }, (_, index) => ({ Id: 'batch-' + index,
    Name: 'Batch ' + index, StartDate: '2500-01-01T00:00:00.0000001Z', EndDate: '2500-01-01T00:00:00.0000002Z' })),
  seriesTimers: Array.from({ length: 131 }, (_, index) => ({ Id: 'series-' + index, Name: 'Series ' + index,
    ...(index === 130 && { Days: null }) })), requests: [
    { name: 'full timer result spans pages', operation: 'timers' },
    { name: 'target cannot skip a later page fault', operation: 'seriesTimer', id: '@series:series-0' },
  ] });
  input.cases.push({ name: 'paged-series-detail', timers: [], seriesTimers: Array.from({ length: 129 }, (_, index) =>
    ({ Id: 'detail-' + index, Name: 'Detail ' + index.toString().padStart(3, '0') })), requests: [
    { name: 'match after the page boundary', operation: 'seriesTimer', id: '@series:detail-128' },
    { name: 'missing after all pages', operation: 'seriesTimer', id: '@series:missing' },
  ] });
  const scenarios = seriesClocks().flatMap(sample => [false, true].map(anyTime =>
    ({ ...sample, name: sample.name + (anyTime ? '-any' : '-fixed'), anyTime })));
  const schedules = scenarios.map(({ name, start, anyTime, programs }) => ({ name, start, anyTime, times: programs.map(row => row.StartDate) }));
  const inputFile = path.join(output, 'input.json'), inputBytes = Buffer.from(JSON.stringify({ ...input, schedules }));
  await writeFile(inputFile, inputBytes, { flag: 'wx' });
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | undefined, store: DomainStore<PostgresDatabase> | undefined, failure;
  const comparisons = [], cleanup = {} as { storeClosed?: boolean; postgresRemoved?: boolean; errors?: unknown[] };
  try {
    const recording = await recordOracle({ project: 'tests/library/fixtures/live-tv-timers/Oracle.csproj',
      output: path.join(output, 'native'), args: [inputFile, '{output}/native.json'] });
    const nativeBytes = await readFile(path.join(output, 'native/native.json'));
    const native = parseLosslessJson(nativeBytes.toString());
    assert.equal(recording.passed, true);
    assert.equal((native! as Record<string, unknown>).inputSha256, hash(inputBytes));
    assert.ok((native! as Record<string, unknown>).actualLiveTvManager && (native! as Record<string, unknown>).actualTimerDtoService && (native! as Record<string, unknown>).actualItemDataProvider);
    assert.equal((native! as Record<string, unknown>).recordingExecutorsStarted, false);
    assert.ok((native! as Record<string, unknown>).programDtoAndImageQueryControlled && (native! as Record<string, unknown>).privateInputsRemoved);
    assert.equal(recording.outputs.find(entry => path.basename(entry.filename) === 'native.json')!.sha256, hash(nativeBytes));
    const nativeSchedules = fixtureRows(native, 'schedules');
    assert.equal(nativeSchedules.length, scenarios.length);
    for (const { name, programs, start, anyTime, fixed } of scenarios) {
      const actual = await seriesDecisions({ Id: name, StartDate: start, RecordAnyChannel: true, RecordAnyTime: anyTime }, programs);
      const expected = nativeSchedules.find(row => row.name === name);
      comparisons.push({ sample: 'series clocks', name, value: actual, native: expected?.decisions });
      assert.deepEqual(actual, expected?.decisions, name);
      assert.deepEqual(actual, anyTime ? programs.map(() => 'New') : fixed, name);
    }
    const channelId = md5Guid('MediaBrowser.Controller.LiveTv.LiveTvChannel' + lowerInvariant('EmbyA4'));
    const programId = md5Guid('MediaBrowser.Controller.LiveTv.LiveTvProgram' + lowerInvariant('EmbyP14'));
    assert.equal((fixtureValue(native!, "bindings") as Record<string, unknown>)['channel-A'], channelId); assert.equal((fixtureValue(native!, "bindings") as Record<string, unknown>)['program-P1'], programId);
    database = await createPostgresTestDatabase(null, 'live_tv_timer_dto');
    store = new DomainStore<import('../../src/database/postgres.js').PostgresDatabase>(database);
    await database.insert('BaseItems', postgresTestRow('BaseItems', { Id: channelId, Name: 'Controlled channel',
      Type: 'MediaBrowser.Controller.LiveTv.LiveTvChannel', ExternalId: 'A' }));
    await database.insert('BaseItems', postgresTestRow('BaseItems', { Id: programId, Name: 'Controlled program',
      Type: 'MediaBrowser.Controller.LiveTv.LiveTvProgram', ExternalId: 'P1', ChannelId: channelId }));
    for (const sample of input.cases) {
      const expected = fixtureRows(native, 'results').find(result => result.name === sample.name);
      assert.ok(expected, sample.name);
      const dataPath = path.join(output, 'node-inputs', sample.name), directory = path.join(dataPath, 'livetv');
      await mkdir(directory, { recursive: true });
      for (const [filename, value] of [['timers.json', sample.timers], ['seriestimers.json', sample.seriesTimers]] satisfies [unknown, unknown][]) {
        await writeFile(path.join(directory, filename), JSON.stringify(value), { flag: 'wx' });
      }
      await database.client.query(`DELETE FROM ${q(database.controlSchema)}.state WHERE key = $1`, [liveTvStateKey]);
      await store.transaction(db => initializeLiveTvState(db, { dataPath }));
      const baseline = await database.getState(liveTvStateKey);
      const programDto = () => {
        const value = fixtureObject(expected, 'programDtoInput');
        return { ...structuredClone(value), Id: fixtureString(value, 'Id') };
      };
      const service: LiveTvTimersService = new LiveTvTimersService({ store, serverId: 'timer-component-server',
        loadProgramDtos: async (_db, ids) => new Map(ids.filter(id => idKey(id) === programId)
          .map(id => [idKey(id), programDto()] as const)),
        liveTv: { getConfiguration: async () => ({ PrePaddingSeconds: -3, PostPaddingSeconds: 12 }) },
        loadProgram: async (id: string) => {
          if (id !== programId) throw libraryError(500, 'Unknown controlled program.');
          return { item: { Name: 'Controlled program', ExternalId: 'P1', IsRepeat: false,
            StartDate: '2500-01-01T01:02:03.0000000Z', EndDate: '2500-01-01T02:02:03.0000000Z', Overview: 'Program overview' },
          dto: programDto(), channel: { Id: channelId, Name: 'Controlled channel' } };
        },
      });
      const resolve = (value: string) => value.startsWith('@timer:') ? identity(value.slice(7))
        : value.startsWith('@series:') ? identity(value.slice(8))
          : value === '@channel:A' ? channelId : value === '@program:P1' ? programId : value;
      for (const request of sample.requests) {
        let value, error;
        try {
          const query = Object.fromEntries(Object.entries((request as ObservationVariants<typeof request>).query ?? {}).map(([key, value]) =>
            [key[0].toLowerCase() + key.slice(1), typeof value === 'string' ? resolve(value) : value] as const));
          if (request.operation === 'timers') value = await service.getTimers(query);
          else if (request.operation === 'timer') value = await service.getTimer(resolve(fixtureString(request, 'id')));
          else if (request.operation === 'series') value = await service.getSeriesTimers(query);
          else if (request.operation === 'seriesTimer') value = await service.getSeriesTimer(resolve(fixtureString(request, 'id')));
          else if (request.operation === 'defaults') {
            const id = (request as ObservationVariants<typeof request>).id;
            value = await service.getNewTimerDefaults(id === undefined ? undefined : resolve(id));
          }
          else assert.fail('Unknown component request.');
        } catch (caught) { error = caught; }
        const observations: readonly Record<string, unknown>[] = fixtureRows(expected, 'observations');
        const target = observations.find(result => result.name === request.name);
        assert.ok(target, request.name);
        comparisons.push({ sample: sample.name, name: request.name, error: failureProperty(error, 'message'), targetError: target!.error,
          ...(value !== undefined && { value: wire(value) }) });
        if (target!.error) assert.equal(failureProperty(error, 'status') ?? failureProperty(error, 'statusCode'), 500, sample.name + ': ' + request.name);
        else {
          assert.equal(error, undefined, (failureProperty(error, 'stack') as string | Error | undefined));
          assert.deepEqual(wire(value), target!.value ?? null, sample.name + ': ' + request.name);
        }
        assert.equal(await database.getState(liveTvStateKey), baseline);
      }
      // File changes after the one-time import cannot become query authority.
      await writeFile(path.join(directory, 'timers.json'), '[]');
      assert.equal(await store.transaction(db => initializeLiveTvState(db, { dataPath })), false);
      assert.equal(await database.getState(liveTvStateKey), baseline);
    }
  } catch (error) { failure = error; }
  finally {
    const errors = [];
    try { await store?.close(); cleanup.storeClosed = true; } catch (error) { errors.push(error); }
    try { await dropPostgresTestDatabase(database); cleanup.postgresRemoved = true; } catch (error) { errors.push(error); }
    cleanup.errors = errors.map(error => failureProperty(error, 'message'));
    await writeFile(path.join(output, 'comparison.json'), JSON.stringify({ passed: !failure && !errors.length,
      phaseAcceptance: false, releaseAcceptance: false, sourceSha256: hash(sourceBytes), comparisons, cleanup,
      error: failureProperty(failure, 'stack') }, (_key, value) => typeof value === 'bigint' ? JSON.rawJSON(String(value)) : value, 2) + '\n');
    if (!failure && errors.length) failure = new AggregateError(errors, 'Timer component cleanup failed.');
  }
  if (failure) throw failure;
});
