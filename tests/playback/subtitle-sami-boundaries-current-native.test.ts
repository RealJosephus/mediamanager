import test from 'node:test';
import { runSubtitleTextScenario } from './helpers/subtitle-text-scenario.ts';
import { subtitleSamiUtf8BoundaryInput } from './fixtures/subtitle-sami-boundaries-current/utf8-bom.mts';
import { generatedBodyProjection, readGeneratedBody } from './fixtures/subtitle-ttml-current/projection.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];
const enabled = process.env.MEDIAMANAGER_JELLYFIN_DLL && process.env.MEDIAMANAGER_TEST_POSTGRES;

test('current Native explicitly UTF-8 SAMI text boundaries match real Local/PG HTTP, public errors and writer readers', {
  skip: !enabled, timeout: 600000,
}, t => runSubtitleTextScenario(t, { prefix: 'subtitle-sami-utf8-boundaries-current', scenarios: subtitleSamiUtf8BoundaryInput(),
  generatedBodyProjection, readGeneratedBody,
  fixtureFiles: [new URL('./fixtures/subtitle-sami-boundaries-current/input.mts', import.meta.url),
    new URL('./fixtures/subtitle-sami-boundaries-current/utf8-bom.mts', import.meta.url),
    new URL('./fixtures/subtitle-sami-boundaries-current/README.md', import.meta.url),
    new URL('./fixtures/subtitle-sami-boundaries-current/.gitattributes', import.meta.url),
    new URL('./fixtures/subtitle-ttml-current/projection.mts', import.meta.url),
    new URL('./fixtures/subtitle-ttml-current/read-generated.mts', import.meta.url),
    new URL('./helpers/subtitle-text-scenario.ts', import.meta.url), new URL(import.meta.url)] }));
