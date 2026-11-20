import test from 'node:test';
import { runSubtitleTextScenario } from './helpers/subtitle-text-scenario.ts';
import { subtitleTtmlInput } from './fixtures/subtitle-ttml-current/input.mts';
import { generatedBodyProjection, readGeneratedBody } from './fixtures/subtitle-ttml-current/projection.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];
const enabled = process.env.MEDIAMANAGER_JELLYFIN_DLL && process.env.MEDIAMANAGER_TEST_POSTGRES;

test('current Native TTML output matches real Local/PG HTTP, complete XML and actual writer-body readers', {
  skip: !enabled, timeout: 600000,
}, t => runSubtitleTextScenario(t, { prefix: 'subtitle-ttml-current', scenarios: subtitleTtmlInput(),
  generatedBodyProjection, readGeneratedBody,
  fixtureFiles: [new URL('./fixtures/subtitle-ttml-current/input.mts', import.meta.url),
    new URL('./fixtures/subtitle-ttml-current/projection.mts', import.meta.url),
    new URL('./fixtures/subtitle-ttml-current/read-generated.mts', import.meta.url),
    new URL('./fixtures/subtitle-ttml-current/README.md', import.meta.url),
    new URL('./fixtures/subtitle-ttml-current/.gitattributes', import.meta.url),
    new URL('./fixtures/subtitle-writers-current/input.mts', import.meta.url),
    new URL('./helpers/subtitle-text-scenario.ts', import.meta.url), new URL(import.meta.url)] }));
