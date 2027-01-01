import assert from 'node:assert/strict';
import { once } from 'node:events';
import { lstatSync, readdirSync, statfsSync } from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import pg from 'pg';

type Usage = { logical: Record<string, number>; allocated: Record<string, number>; availableBytes: number };
type Volumes = Record<string, Usage>;
const intervalMs = 150;

function category(file: string, artwork: string) {
  if (file.startsWith(artwork + '/')) return 'sharedArtwork';
  const receiver = file.startsWith('/destination/');
  if (file.startsWith('/Movies/')) return 'media';
  if (/\/data\/plugins\/node\/node_modules\/@mediamanager\/plugin-sdk\/metadata\/[\w-]+\.js$/u.test(file)) return 'pluginModules';
  if (/\/(?:inactive-|source-|input-|template-)?metadata\//u.test(file))
    return receiver ? 'receiverArtwork' : 'extraArtwork';
  if (/\/(?:\.?jellyfin\.db(?:\.mediamanager-export-staging)?|\.mediamanager-[a-f0-9-]{36}\.db)(?:-wal|-journal|-shm)?$/u.test(file)) {
    if (/(?:-wal|-journal|-shm)$/u.test(file)) return receiver ? 'receiverJournal' : 'sqliteJournal';
    if (file === '/original/data/data/jellyfin.db') return 'originalCatalog';
    if (file === '/Returned/instance/data/data/jellyfin.db') return 'returnCatalog';
    if (file === '/destination/bundle/instance/data/data/jellyfin.db') return 'receiverCatalog';
    if (file.startsWith('/Returned/.staging/')) return 'buildingReturn';
    return receiver ? 'buildingReceiver' : 'extraCatalog';
  }
  if (file.includes('/.mediamanager-exchange/')) return 'exchangeRecords';
  if (file.includes('/data/plugins/') || file.includes('/.plugin-snapshot/')) return 'privatePlugins';
  if (file.endsWith('/.incoming')) return 'incomingFile';
  return receiver ? 'receiverOther' : 'other';
}

// The workspace includes the real receiver volume. Deduplicate hard links,
// including the link used to publish a verified SQLite file. Do not follow
// symlinks out of the disposable test directory.
function measure(root: string, artwork: string, devices: Map<bigint, string>, live: boolean) {
  const relative = path.relative(root, artwork);
  const external = relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
  const photos = external ? '/separate-artwork' : '/' + relative.split(path.sep).join('/');
  const volumes: Volumes = {};
  const seen = new Set<string>();
  function visit(file: string, name: string) {
    try {
      const info = lstatSync(file, { bigint: true });
      if (info.isSymbolicLink()) return;
      if (info.isDirectory()) {
        for (const child of readdirSync(file)) visit(path.join(file, child), name + '/' + child);
        return;
      }
      if (!info.isFile()) return;
      const key = info.dev + '/' + info.ino;
      if (info.ino && seen.has(key)) return;
      seen.add(key);
      let device = devices.get(info.dev);
      if (!device) devices.set(info.dev, device = 'volume' + (devices.size + 1));
      if (!volumes[device]) {
        const fs = statfsSync(path.dirname(file), { bigint: true });
        volumes[device] = { logical: {}, allocated: {}, availableBytes: Number(fs.bavail * fs.bsize) };
      }
      const kind = category(name, photos), volume = volumes[device];
      volume.logical[kind] = (volume.logical[kind] ?? 0) + Number(info.size);
      // libuv does not expose allocated file blocks on Windows.
      if (process.platform !== 'win32') volume.allocated[kind] = (volume.allocated[kind] ?? 0) + Number(info.blocks) * 512;
    } catch (error) {
      if (live && ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
      throw error;
    }
  }
  visit(root, '');
  if (external) visit(artwork, photos);
  for (const volume of Object.values(volumes)) {
    for (const usage of [volume.logical, volume.allocated]) {
      if (Object.keys(usage).length) usage.total = Object.values(usage).reduce((sum, bytes) => sum + bytes, 0);
    }
  }
  return volumes;
}

// SQLite conversion and the SSH client can synchronously block the main
// thread. Keep sampling on a separate thread even during those intervals.
if (!isMainThread && workerData?.type === 'native-handoff-space') {
  const { root, artwork } = workerData as { root: string; artwork: string };
  const devices = new Map<bigint, string>();
  const peaks: Volumes = {};
  let samples = 0;
  const sample = (live: boolean) => {
    const snapshot = measure(root, artwork, devices, live);
    samples++;
    for (const [device, current] of Object.entries(snapshot)) {
      const peak = peaks[device] ??= { logical: {}, allocated: {}, availableBytes: current.availableBytes };
      peak.availableBytes = Math.min(peak.availableBytes, current.availableBytes);
      for (const field of ['logical', 'allocated'] as const) {
        for (const [key, bytes] of Object.entries(current[field]))
          peak[field][key] = Math.max(peak[field][key] ?? 0, bytes);
      }
    }
    return snapshot;
  };
  const before = sample(false);
  const timer = setInterval(() => sample(true), intervalMs);
  parentPort!.once('message', () => {
    clearInterval(timer);
    const after = sample(false);
    parentPort!.postMessage({ before, after, samples, peaks, intervalMs });
  });
  parentPort!.postMessage('ready');
}

export function handoffSpace(t: TestContext, root: string, artwork: string, connectionString: string, schemas: Set<string>) {
  const separate = lstatSync(root).dev !== lstatSync(artwork).dev;
  return async function measured<T>(phase: string, operation: () => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString });
    await client.connect();
    try {
      // Table and index sizes are scoped to this test. Database size, WAL
      // and free space can also reflect unrelated work on the same runner.
      const boundary = async (initial: string | null) => {
        const { rows: [db] } = await client.query('SELECT pg_database_size(current_database())::float8 AS bytes, ' +
          'pg_current_wal_insert_lsn() AS lsn, pg_wal_lsn_diff(pg_current_wal_insert_lsn(),$1::pg_lsn)::float8 AS wal', [initial]);
        const { rows } = await client.query('SELECT n.nspname, ' +
          "sum(pg_table_size(c.oid)) FILTER (WHERE c.relkind <> 'S')::float8 AS tables, " +
          "sum(pg_indexes_size(c.oid)) FILTER (WHERE c.relkind <> 'S')::float8 AS indexes, " +
          "sum(pg_total_relation_size(c.oid)) FILTER (WHERE c.relkind = 'S')::float8 AS sequences " +
          "FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace " +
          "WHERE c.relkind IN ('r','m','S') AND n.nspname = ANY($1::text[]) GROUP BY n.nspname",
          [[...schemas].flatMap(name => [name, name + '__mm'])]);
        const storage = [...schemas].map(name => {
          const entry = rows.find(row => row.nspname === name);
          const control = rows.find(row => row.nspname === name + '__mm');
          assert.ok(entry?.tables > 0 && entry?.indexes > 0);
          assert.ok(control?.tables > 0);
          return { tableBytes: entry.tables, indexBytes: entry.indexes, sequenceBytes: entry.sequences ?? 0,
            controlBytes: control.tables + control.indexes + (control.sequences ?? 0) };
        });
        return { lsn: db.lsn, databaseBytes: db.bytes, clusterWalBytes: db.wal, schemas: storage };
      };
      const before = await boundary(null);
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { type: 'native-handoff-space', root, artwork }, execArgv: [],
      });
      let failure: unknown;
      worker.on('error', error => { failure = error; });
      try {
        const [ready] = await once(worker, 'message');
        assert.equal(ready, 'ready');
        try {
          return await operation();
        } finally {
          if (failure) throw failure;
          const result = once(worker, 'message');
          worker.postMessage('stop');
          const [space] = await result;
          const after = await boundary(before.lsn);
          t.diagnostic('HANDOFF_SPACE ' + JSON.stringify({ phase, ...space, postgres: { before, after } }));
          const bytes = (volumes: Volumes, key: string) => Object.values(volumes)
            .reduce((sum, volume) => sum + (volume.logical[key] ?? 0), 0);
          for (const boundary of [space.before, space.after] as Volumes[]) {
            const disks = Object.values(boundary);
            const catalog = disks.find(disk => disk.logical.originalCatalog > 0);
            const photos = disks.find(disk => disk.logical.sharedArtwork > 0);
            assert.ok(catalog && photos);
            assert.equal(photos !== catalog, separate);
            if (separate) assert.equal(photos.logical.total, photos.logical.sharedArtwork);
          }
          for (const key of ['originalCatalog', 'sharedArtwork', 'media']) {
            assert.ok(bytes(space.before, key) > 0, 'Missing ' + key + ' before ' + phase);
            assert.equal(bytes(space.after, key), bytes(space.before, key), key + ' size changed during ' + phase);
          }
          if (phase === 'return') assert.ok(bytes(space.after, 'returnCatalog') > 0);
          if (phase === 'ssh') {
            assert.ok(bytes(space.after, 'receiverCatalog') > 0);
            assert.equal(bytes(space.after, 'receiverArtwork'), bytes(space.before, 'sharedArtwork'));
          }
          if (phase === 'ssh-reinstall') {
            for (const key of ['receiverCatalog', 'receiverArtwork', 'returnCatalog']) {
              assert.ok(bytes(space.before, key) > 0);
              assert.equal(bytes(space.after, key), bytes(space.before, key));
            }
            assert.equal(after.schemas.length, before.schemas.length + 1);
          }
          for (const volume of Object.values(space.peaks as Volumes)) {
            assert.equal(volume.logical.extraCatalog ?? 0, 0, 'Unexpected copy of the main database during ' + phase);
            assert.equal(volume.logical.extraArtwork ?? 0, 0, 'Unexpected copy of the shared artwork during ' + phase);
          }
          for (const volume of Object.values(space.after as Volumes)) {
            for (const key of ['buildingReturn', 'buildingReceiver', 'incomingFile'])
              assert.equal(volume.logical[key] ?? 0, 0, 'Unfinished ' + key + ' after ' + phase);
          }
        }
      } finally { await worker.terminate(); }
    } finally { await client.end(); }
  };
}
