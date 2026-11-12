import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseMetadataName } from '../../src/metadata/naming.js';
import { TmdbClient } from '../../plugins/tmdb/client.js';
import { defaultTmdbApiKey } from '../../plugins/tmdb/default-key.js';

const cases: typeof import('./fixtures/naming-oracle.json') = JSON.parse(readFileSync(new URL('./fixtures/naming-oracle.json', import.meta.url), 'utf8'));
test('metadata lookup name and year match the current native naming DLL', () => {
  for (const sample of cases) assert.deepEqual(parseMetadataName(sample.Input), { Name: sample.Name, Year: sample.Year }, String(sample.Input));
});
test('metadata lookup preserves year precedence and consecutive release annotations', () => {
  const examples: [string, string, number | null][] = [
    ['Weekend Matinee (1985) restored (2002)', 'Weekend Matinee (1985) restored', 2002],
    ['Morning Show - 2020', 'Morning Show', 2020],
    ['Anniversary 2024-01-02', 'Anniversary 2024-01-02', null],
    ['🌙夏 (1998)', '🌙夏', 1998],
    ['Note only\nArchive (1999)\nRestoration (2001)', 'Archive', 1999],
    ['Circle [restored]　 [English].mkv', 'Circle', null],
  ];
  for (const [input, Name, Year] of examples) assert.deepEqual(parseMetadataName(input), { Name, Year }, input);
});
test('TMDB runtime uses the source public application default and preserves configured key overrides', async () => {
  for (const [configuration, apiKey, expected] of [[{}, undefined, defaultTmdbApiKey], [{ TmdbApiKey: '' }, undefined, defaultTmdbApiKey], [{ TmdbApiKey: 'configured-fixture' }, undefined, 'configured-fixture'], [{ TmdbApiKey: 'configured-fixture' }, 'injected-fixture', 'injected-fixture']] as const) {
    let valid = false;
    const client = new TmdbClient({ configuration, apiKey, fetch: async url => { valid = new URL(url instanceof Request ? url.url : url).searchParams.get('api_key') === expected; return Response.json({}); } });
    await client.request('fixture'); assert.equal(valid, true); client.close();
  }
});
