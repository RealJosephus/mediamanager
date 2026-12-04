import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { tableDefinition } from '../../src/database/model.js';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { currentNativeSqliteInputs } from '../../tools/validation/current-native-sqlite-inputs.ts';
import { fixtureRow } from '../database/fixtures.ts';

export const requiredValidationServices = ['currentNativeSqlite'];
const itemData = (filename: string) => '{"path":' + JSON.stringify(filename) + ',"nested":{' + JSON.stringify(filename)
  + ':[9223372036854775807,-9223372036854775808,-0,1.2300e+12]}}';

test('both fixture preparation commands relocate a current Jellyfin SQLite database from an isolated working directory', {
  skip: !process.env.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE,
}, async t => {
  const supplied = await currentNativeSqliteInputs();
  const cwd = await mkdtemp(path.join(tmpdir(), 'mediamanager-prepare-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const evidence = path.join(cwd, '.test-input', 'evidence');
  const scenario = path.join(evidence, 'core-flow-20260926'), reference = path.join(scenario, 'reference');
  const candidate = path.join(cwd, 'candidate'), output = path.join(cwd, 'output');
  for (const directory of [path.join(reference, 'config'), path.join(reference, 'data', 'data'), candidate, output]) {
    await mkdir(directory, { recursive: true });
  }
  const movie = randomUUID(), initial = path.join(scenario, 'initial.db');
  const mediaPath = (root: string) => path.join(root, 'media', 'clip.mkv');
  await copyFile(supplied.filename, initial);
  const seed = new SqliteDatabase(initial, { requireMigrationHistory: true });
  try {
    seed.insert('BaseItems', { ...fixtureRow(tableDefinition('BaseItems')), Id: movie, Type: 'Movie',
      Path: mediaPath(reference), Data: itemData(mediaPath(reference)), TotalBitrate: 12345, RunTimeTicks: 9223372036854775807n });
  } finally { seed.close(); }
  await copyFile(initial, path.join(candidate, 'returned.db'));
  await writeFile(path.join(scenario, 'identities.json'), JSON.stringify({ movie }));
  await writeFile(path.join(reference, 'config', 'settings.json'), itemData(mediaPath(reference)) + '\n');
  await writeFile(path.join(reference, 'config', 'network.xml'), '<Network><InternalHttpPort>8096</InternalHttpPort><PublicHttpPort>8096</PublicHttpPort></Network>');

  const returned = path.join(output, 'returned'), streams = path.join(evidence, 'media-streams-20260926');
  for (const [command, args, destination, port] of [
    [new URL('../../tools/compat/prepare-core-return.ts', import.meta.url), [scenario, candidate, returned, '18123'], returned, 18123],
    [new URL('../library/record-streams.ts', import.meta.url), ['prepare'], streams, 18309],
  ] as const) {
    const stdout = execFileSync(process.execPath, [fileURLToPath(command), ...args], {
      cwd, encoding: 'utf8', env: { ...process.env, MEDIAMANAGER_VALIDATION_OUTPUT_ROOT: output }, windowsHide: true,
    });
    assert.deepEqual(JSON.parse(stdout), { prepared: destination, port });
    assert.equal(await readFile(path.join(destination, 'config', 'network.xml'), 'utf8'),
      `<Network><InternalHttpPort>${port}</InternalHttpPort><PublicHttpPort>${port}</PublicHttpPort></Network>`);
    const settings = await readFile(path.join(destination, 'config', 'settings.json'), 'utf8');
    assert.equal(JSON.parse(settings).path, mediaPath(destination));
    assert.match(settings, /9223372036854775807,\s*-9223372036854775808,\s*-0,\s*1\.2300e\+12/u);

    const db = new SqliteDatabase(path.join(destination, 'data', 'data', 'jellyfin.db'), { readOnly: true, requireMigrationHistory: true });
    try {
      const [row] = db.rows('BaseItems', { where: { Id: movie } });
      assert.equal(row.Path, mediaPath(destination)); assert.equal(row.Data, itemData(mediaPath(destination)));
      assert.equal(row.RunTimeTicks, 9223372036854775807n);
      if (destination === streams) {
        assert.equal(row.TotalBitrate, null);
        const tracks = db.rows('MediaStreamInfos', { where: { ItemId: movie } });
        assert.equal(tracks.length, 7);
        assert.equal(tracks.find(track => track.StreamIndex === 5)?.Path, path.join(streams, 'data', 'fixture.zh.ass'));
      } else {
        assert.equal(row.TotalBitrate, 12345);
        const receipt = JSON.parse(await readFile(path.join(returned, 'return-preparation.json'), 'utf8'));
        assert.equal(receipt.nativePathsRebased, true); assert.equal(receipt.source, candidate);
      }
    } finally { db.close(); }
  }
});
