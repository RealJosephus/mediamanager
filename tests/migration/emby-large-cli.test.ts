import { failureProperty } from '../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { exchangeFixture, exchangeId, stoppedEmby, withCatalog } from './emby-exchange-fixture.ts';
import { toBlob } from '../../src/migration/emby/format.js';
import { exists, fileHash, stateDirectory } from '../../src/migration/emby/files.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { dropPostgresTestDatabase, postgresTestConnectionString } from '../database/postgres-fixture.ts';
export const requiredValidationServices = ['postgres'];

const operator = fileURLToPath(new URL('../../tools/database/emby.ts', import.meta.url));
const observer = new URL('./fixtures/emby-catalog-memory.mts', import.meta.url).href;
const oldSpaceMiB = 256;
const maxRssMiB = 768;
const stages = ['catalogs-read', 'baseline-loaded', 'changes-indexed', 'target-committed', 'receipts-written', 'publication-ready', 'exit'];

for (const reuse of [false, true]) test(
  reuse ? 'one-volume Emby handoff returns 100000 long descriptions with no catalog or unchanged text in its receipts'
    : 'the ordinary Emby operator CLI imports and returns 100000 long descriptions in separate new processes',
  {
    timeout: 1200000,
  },
  async (t) => {
    const fixture = await exchangeFixture(t);
    const schema = 'large_return_' + randomUUID().replaceAll('-', '').slice(0, 20);
    t.after(async () =>
      dropPostgresTestDatabase(await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema }))
    );
    const count = 100000;
    const overview = 'x'.repeat(3000);
    const insert = fixture.emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name,Overview) VALUES(?,?,5,?,?)');
    fixture.emby.exec('BEGIN');
    for (let id = 1; id <= count; id++) insert.run(id, toBlob(exchangeId(id)), 'Movie ' + id, overview + id);
    fixture.emby.exec('COMMIT');
    const source = await stoppedEmby(fixture);
    const artwork = path.join(source, 'metadata'), catalog = path.join(source, 'data/library.db');
    const original = reuse && await fileHash(catalog);
    if (reuse) {
      await mkdir(artwork);
      await writeFile(path.join(artwork, 'poster.png'), 'keep this one volume');
    }
    const manager = path.join(fixture.directory, 'manager'),
      returned = path.join(fixture.directory, 'returned');
    t.diagnostic(JSON.stringify({ oldSpaceMiB, maxRssMiB, rows: count, descriptionBytes: count * overview.length }));
    type MemorySample = { stage: string; heapUsed: number; heapLimit: number; peakRssKiB: number; phasePeakRssKiB: number; rss: number };
    const measurements: Array<{ direction: string; samples: MemorySample[] }> = [];
    for (const [direction, input, output] of [
      ['import', source, manager],
      ['export', manager, returned],
    ] satisfies [unknown, unknown, unknown][]) {
      const args = [
        '--max-old-space-size=' + oldSpaceMiB,
        '--import', observer,
        operator,
        direction,
        '--source',
        input,
        ...reuse ? ['--metadata', 'reuse', ...direction === 'export' ? ['--template', source] : []] : [],
        '--output',
        output,
        '--schema',
        schema,
        '--postgres-url-env',
        'MEDIAMANAGER_TEST_POSTGRES',
      ];
      let result;
      try {
        const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
          execFile(process.execPath, args, { timeout: 540000, killSignal: 'SIGKILL', windowsHide: true }, (error, output, stderr) => {
            if (error) reject(Object.assign(error, { stderr }));
            else resolve({ stdout: output, stderr });
          });
        });
        result = JSON.parse(stdout);
        const samples: MemorySample[] = stderr.split(/\r?\n/u).filter((line) => line.startsWith('EXCHANGE_MEMORY '))
          .map((line) => JSON.parse(line.slice('EXCHANGE_MEMORY '.length)));
        t.diagnostic(JSON.stringify({ direction, samples }));
        measurements.push({ direction, samples });
        assert.deepEqual(samples.map((sample) => sample.stage), stages);
        for (const sample of samples) {
          assert.ok(sample.heapUsed > 0 && sample.heapUsed < sample.heapLimit);
          assert.ok(sample.peakRssKiB > 0 && sample.rss > 0);
          assert.ok(sample.phasePeakRssKiB >= Math.ceil(sample.rss / 1024));
        }
      } catch (error) {
        const stderr = String(failureProperty(error, 'stderr') ?? failureProperty(error, 'message')).replaceAll(postgresTestConnectionString!, '[database]');
        const fatal = stderr
          .split(/\r?\n/u)
          .find((line) => /FATAL ERROR|heap out of memory|SQLITE_|ENOSPC/iu.test(line));
        throw new Error(
          direction + ' failed (' + (failureProperty(error, 'signal') ?? failureProperty(error, 'code') ?? 'validation') + '): ' + (fatal ?? stderr.slice(-1200))
        );
      }
      const { sourceRecords, targetRecords } = result;
      t.diagnostic(JSON.stringify({ phase: direction, completed: true, sourceRecords, targetRecords }));
      assert.equal(sourceRecords, count);
      assert.equal(targetRecords, count);
      if (reuse) {
        const state = path.join(output, stateDirectory);
        assert.equal(await exists(path.join(state, 'source-metadata')), false);
        assert.equal(await exists(path.join(state, 'origin/data/data/jellyfin.db')), false);
        assert.equal(await exists(path.join(state, 'origin/data/library.db')), false);
        assert.equal(await exists(path.join(state, 'origin/data/users.db')), false);
        assert.equal(await exists(path.join(output, 'data/data/jellyfin.db')), false);
        assert.equal(await exists(path.join(output, direction === 'import' ? 'data/metadata' : 'metadata')), false);
        assert.equal(await readFile(path.join(artwork, 'poster.png'), 'utf8'), 'keep this one volume');
        assert.equal(await fileHash(catalog), original);
        let differences = 0;
        for (const file of await readdir(state)) {
          if (!/^(source|target)-\d+\.json$/u.test(file)) continue;
          const bytes = await readFile(path.join(state, file));
          assert.ok(!bytes.includes(overview), 'An unchanged overview was written into the handoff receipt');
          differences += bytes.length;
        }
        t.diagnostic(JSON.stringify({ direction, nativeBytes: (await stat(catalog)).size, differenceBytes: differences }));
        assert.ok(differences < count * overview.length);
      }
    }
    withCatalog(returned, 'emby', (db) => {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM MediaItems').get()!.n, count);
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM MediaItems WHERE Overview IS NOT (? || Id)').get(overview)!.n,
        0
      );
    });
    // Collect the return trip whenever the import produced a valid instance.
    for (const { direction, samples } of measurements) {
      for (const sample of samples) {
        assert.ok(sample.phasePeakRssKiB <= maxRssMiB * 1024, direction + ' exceeded its sampled RSS budget at ' + sample.stage);
        assert.ok(sample.peakRssKiB <= maxRssMiB * 1024, direction + ' exceeded its RSS budget at ' + sample.stage);
      }
    }
  }
);
