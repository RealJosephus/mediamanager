import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { declareNativeHttpTestFile } from '../helpers/native-http-test-file.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { artistFilterInput } from '../../tools/compat/artist-filter-input.ts';
import { recordArtistFilters } from '../../tools/compat/record-artist-filters.ts';
import { loadCurrentByNameScenario, compareCurrentByNameCandidate } from '../helpers/current-byname-filter-scenario.ts';

const nativeCallback = declareNativeHttpTestFile({ enabled: Boolean(process.env.MEDIAMANAGER_TEST_POSTGRES && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE) });

const bytes = await readFile(new URL('./fixtures/current-byname-filters/artist-input.json', import.meta.url));
for (const mode of ['probe-unknown-credit', 'probe-bom-credit', 'probe-request-order', 'probe-bom-order']) {
  test(`postgres: current native artist ${mode} preserves selector creation and request order`, {
    skip: !process.env.MEDIAMANAGER_TEST_POSTGRES || !process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE,
    timeout: 300000,
  }, nativeCallback(async () => {
    const fixture = artistFilterInput(JSON.parse(bytes.toString('utf8')), mode);
    const output = path.join(validationOutputRoot(), `current-artist-${mode}-${randomUUID()}`);
    const startedAt = new Date().toISOString();
    await recordArtistFilters(output, 19000, mode);
    const interval = { startedAt, finishedAt: new Date().toISOString() };
    const scenario = await loadCurrentByNameScenario('artist', output, bytes, interval, { fixture, mode });
    assert.equal(scenario.records.length, 2);
    await compareCurrentByNameCandidate(scenario);
  }));
}
