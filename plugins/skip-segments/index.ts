import { createHash, randomUUID } from 'node:crypto';
import { quoteIdentifier } from '@mediamanager/plugin-sdk/database/model';
import { ScheduledTaskWorker } from '@mediamanager/plugin-sdk/tasks/refresh-library-task';
import { chapterIntervals, recurringInterval } from './detection.js';
import type { FingerprintWindow, SegmentChapter, SegmentInterval, SegmentKind } from './detection.js';
import { rollingCredits } from './rolling-credits.js';
import type { CreditFrames } from './rolling-credits.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import type { NativeItemRow } from '../../src/database/postgres-item-query-contracts.js';
import type { PostgresStore } from '../../src/database/query-contracts.js';

const name = 'MediaManager Intro and Credits';
const movie = 'MediaBrowser.Controller.Entities.Movies.Movie',
  episode = 'MediaBrowser.Controller.Entities.TV.Episode';
const columns = [
  'Id',
  'Type',
  'Path',
  'SeasonId',
  'IndexNumber',
  'RunTimeTicks',
  'DateModified',
  'IsVirtualItem',
] as const;
const second = 10000000n;

type SegmentItem = Pick<NativeItemRow, typeof columns[number]>;
type PlayableSegmentItem = SegmentItem & { Path: string; RunTimeTicks: bigint };
type StoredSegment = SegmentInterval & { Id: string };
type TaskOptions = Omit<NonNullable<ConstructorParameters<typeof ScheduledTaskWorker>[0]>, 'definition' | 'run'>;

interface SegmentAnalysisOperation {
  signal: AbortSignal;
  reportProgress(value: number): unknown;
}

interface SegmentAnalysisServices {
  store: Pick<PostgresStore<PostgresDatabase>, 'run'>;
  mediaSegments: {
    providerEnabled(id: string, name: string): Promise<boolean>;
    heldTypes(id: string, signal: AbortSignal): Promise<ReadonlySet<number>>;
    saveMissing(item: SegmentItem, name: string, candidates: StoredSegment[], signal: AbortSignal): Promise<void>;
    hasPublishedProvider(name: string): Promise<boolean>;
  };
  readSegmentFingerprint?(item: PlayableSegmentItem, start: number, duration: number, signal: AbortSignal): Promise<FingerprintWindow['hashes']>;
  readSegmentCreditFrames?(item: PlayableSegmentItem, start: number, duration: number, signal: AbortSignal): Promise<CreditFrames>;
  canReadPublishedIntroSkipper?: boolean;
  onAnalysisError(error: unknown): unknown;
}

interface SegmentContext {
  logger: { warn(error: unknown): unknown };
  register(kind: 'mediaSegment', extension: { name: string }): unknown;
  register(kind: 'task', extension: { create(options: TaskOptions): ScheduledTaskWorker }): unknown;
}

function playable(item: SegmentItem): item is PlayableSegmentItem {
  return Boolean(item.Path && item.RunTimeTicks);
}

function readChapter(row: { readonly Name?: unknown; readonly StartPositionTicks?: unknown }): SegmentChapter {
  const { Name } = row;
  const ticks = row.StartPositionTicks;
  const StartPositionTicks = typeof ticks === 'number' && Number.isSafeInteger(ticks) ? BigInt(ticks) : ticks;
  if ((Name != null && typeof Name !== 'string') || (StartPositionTicks != null && typeof StartPositionTicks !== 'bigint')) {
    throw new TypeError('The analysis chapter has invalid native metadata.');
  }
  return { Name, StartPositionTicks };
}

function windowFor(item: PlayableSegmentItem, type: SegmentKind) {
  const length = Number(item.RunTimeTicks / second),
    duration = Math.min(type === 5 ? 600 : 420, Math.floor(length / 3));
  return { start: type === 5 ? 0 : length - duration, duration };
}

export async function scanSegments(services: SegmentAnalysisServices, { signal, reportProgress }: SegmentAnalysisOperation): Promise<void> {
  const { store, mediaSegments, readSegmentFingerprint } = services;
  // The LRU holds decoded fingerprints of only a few neighbouring episodes.
  const fingerprints = new Map<string, FingerprintWindow>();
  async function fingerprint(item: PlayableSegmentItem, type: SegmentKind): Promise<FingerprintWindow | null> {
    const { start, duration } = windowFor(item, type);
    if (duration < 22) return null;
    const key = [item.Id, item.Path, item.DateModified, item.RunTimeTicks, type].join('/');
    const saved = fingerprints.get(key);
    if (saved) {
      fingerprints.delete(key);
      fingerprints.set(key, saved);
      return saved;
    }
    if (!readSegmentFingerprint) throw new TypeError('A segment fingerprint reader is required.');
    const hashes = await readSegmentFingerprint(item, start, duration, signal);
    const value = { start, hashes };
    if (fingerprints.size >= 16) {
      const oldest = fingerprints.keys().next();
      if (!oldest.done) fingerprints.delete(oldest.value);
    }
    fingerprints.set(key, value);
    return value;
  }
  const criteria = { where: { IsVirtualItem: false }, whereIn: { Type: [movie, episode] } };
  const cacheTable = (db: PostgresDatabase) => quoteIdentifier(db.controlSchema) + '.skip_segment_analysis';
  await store.run(
    async (db) => {
      await db.ensureMediaSegmentStorage();
      await db.client.query(
        'DELETE FROM ' +
          cacheTable(db) +
          ' c WHERE NOT EXISTS (SELECT 1 FROM ' +
          quoteIdentifier(db.schemaName) +
          '."BaseItems" b WHERE b."Id"=c.item_id)',
      );
    },
    { signal },
  );
  let after: { Id: string } | undefined, count = 0;
  const total = await store.run(
    async (db) =>
      (
        await db.client.query<{ n: string }>(
          'SELECT COUNT(*) AS n FROM ' +
            quoteIdentifier(db.schemaName) +
            '."BaseItems" WHERE "IsVirtualItem" IS FALSE AND "Type" = ANY($1::bytea[])',
          [[Buffer.from(movie), Buffer.from(episode)]],
        )
      ).rows[0].n,
    { signal },
  );
  while (true) {
    signal.throwIfAborted();
    const page = await store.run((db) => db.rows('BaseItems', { ...criteria, columns, after, limit: 32 }), {
      signal,
    });
    if (!page.length) break;
    for (const item of page) {
      signal.throwIfAborted();
      reportProgress(Math.min(100, (100 * count++) / Math.max(1, Number(total))));
      if (!playable(item) || !(await mediaSegments.providerEnabled(item.Id, name))) continue;
      const held = await mediaSegments.heldTypes(item.Id, signal);
      if (held.has(4) && held.has(5)) continue;
      const chapters = await store.run(
        (db) => db.rows('Chapters', { where: { ItemId: item.Id }, orderBy: [{ column: 'ChapterIndex' }] }),
        { signal },
      );
      const nativeChapters = chapters.map(readChapter);
      const candidates = chapterIntervals(nativeChapters, item.RunTimeTicks).filter((s) => !held.has(s.Type));
      const references: PlayableSegmentItem[] = [];
      const { SeasonId: seasonId, IndexNumber: indexNumber } = item;
      const hasSeasonId = typeof seasonId === 'string' && seasonId.length > 0 && seasonId !== '00000000-0000-0000-0000-000000000000';
      if (readSegmentFingerprint && item.Type === episode && hasSeasonId && indexNumber != null) {
        // Neighbouring episodes are more likely to share a theme after a mid-season change.
        const peers = await store.run(
          async (db) => {
            const result = await db.client.query<{ Id: Buffer }>(
              'SELECT "Id" FROM ' +
                quoteIdentifier(db.schemaName) +
                '."BaseItems" WHERE "SeasonId"=$1 AND "Type"=$2 AND "IsVirtualItem" IS FALSE AND "IndexNumber"<>$3 ' +
                'ORDER BY abs("IndexNumber"::bigint-$3::bigint),"IndexNumber","Id" LIMIT 12',
              [Buffer.from(seasonId), Buffer.from(episode), indexNumber],
            );
            const ids = result.rows.map((r) => r.Id.toString('utf8'));
            if (!ids.length) return [];
            const rows = await db.rows('BaseItems', { whereIn: { Id: ids }, columns });
            const byId = new Map(rows.map((row) => [row.Id, row]));
            return ids.map((id) => byId.get(id)).filter((row): row is SegmentItem => row !== undefined);
          },
          { signal },
        );
        const numbers = new Set([indexNumber]);
        for (const p of peers) {
          if (
            p.IndexNumber == null ||
            numbers.has(p.IndexNumber) ||
            p.Path === item.Path ||
            !playable(p)
          )
            continue;
          if (!(await mediaSegments.providerEnabled(p.Id, name))) continue;
          numbers.add(p.IndexNumber);
          references.push(p);
          if (references.length === 3) break;
        }
      }
      const revision = (row: SegmentItem) => [row.Id, row.Path, row.RunTimeTicks, row.DateModified];
      const signatureFor = (heldTypes: ReadonlySet<number>) =>
        createHash('sha256')
          .update(
            JSON.stringify(
              [
                3,
                Boolean(readSegmentFingerprint),
                Boolean(services.readSegmentCreditFrames),
                revision(item),
                nativeChapters.map((c) => [c.Name, c.StartPositionTicks]),
                references.map(revision),
                [...heldTypes].sort((a, b) => a - b),
              ],
              (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v),
            ),
          )
          .digest('hex');
      const signature = signatureFor(held);
      const key = Buffer.from(item.Id);
      const unchanged = await store.run(
        (db) =>
          db.client.query('SELECT 1 FROM ' + cacheTable(db) + ' WHERE item_id=$1 AND signature=$2', [
            key,
            signature,
          ]),
        { signal },
      );
      if (unchanged.rowCount) continue;
      let completed = true;
      for (const type of [5, 4] as const) {
        if (held.has(type) || candidates.some((c) => c.Type === type) || !references.length) continue;
        try {
          const target = await fingerprint(item, type),
            other: FingerprintWindow[] = [];
          if (!target) continue;
          for (const peer of references) {
            try {
              const window = await fingerprint(peer, type);
              if (window) other.push(window);
            } catch (error) {
              signal.throwIfAborted();
              services.onAnalysisError(error);
              completed = false;
            }
          }
          const found = recurringInterval(target, other, type, { expectedPeers: references.length, runtime: item.RunTimeTicks });
          if (found) candidates.push(found);
        } catch (error) {
          signal.throwIfAborted();
          // A missing track, unavailable file or unsupported muxer cannot invalidate known chapters.
          services.onAnalysisError(error);
          completed = false;
        }
      }
      if (services.readSegmentCreditFrames && !held.has(4) && !candidates.some((c) => c.Type === 4)) {
        const { duration } = windowFor(item, 4);
        if (duration >= 22) {
          const start = Number(item.RunTimeTicks) / Number(second) - duration;
          try {
            const sample = await services.readSegmentCreditFrames(item, start, duration, signal);
            candidates.push(...rollingCredits(sample, start, item.RunTimeTicks));
          } catch (error) {
            signal.throwIfAborted();
            services.onAnalysisError(error);
            completed = false;
          }
        }
      }
      if (candidates.length)
        await mediaSegments.saveMissing(
          item,
          name,
          candidates.map((s) => ({ ...s, Id: randomUUID().toUpperCase() })),
          signal,
        );
      if (completed) {
        const finalHeld = candidates.length ? await mediaSegments.heldTypes(item.Id, signal) : held;
        await store.run(
          (db) =>
            db.client.query(
              'INSERT INTO ' +
                cacheTable(db) +
                ' SELECT "Id",$2 FROM ' +
                quoteIdentifier(db.schemaName) +
                '."BaseItems" WHERE "Id"=$1 ON CONFLICT(item_id) DO UPDATE SET signature=excluded.signature',
              [key, signatureFor(finalHeld)],
            ),
          { signal },
        );
      }
    }
    after = { Id: page[page.length - 1].Id };
  }
  reportProgress(100);
}

export async function activate(context: SegmentContext) {
  return {
    async connect(services: Omit<SegmentAnalysisServices, 'onAnalysisError'>) {
      await context.register('mediaSegment', { name });
      if (
        services.canReadPublishedIntroSkipper &&
        (await services.mediaSegments.hasPublishedProvider('Intro Skipper'))
      ) {
        await context.register('mediaSegment', { name: 'Intro Skipper' });
      }
      await context.register('task', {
        create(options) {
          const workerOptions = {
            ...options,
            definition: {
              id: 'bcd5e75481194582b93a354f9ffec0c6',
              key: 'AnalyzeIntroAndCredits',
              name: 'Detect intros and credits',
              description: 'Find missing segments from chapters, recurring season audio and rolling credits.',
              category: 'Library',
              defaultTriggers: [{ Type: 'DailyTrigger', TimeOfDayTicks: 108000000000n }],
            },
            run: (operation: SegmentAnalysisOperation) =>
              scanSegments({ ...services, onAnalysisError: context.logger.warn }, operation),
          };
          return new ScheduledTaskWorker(workerOptions);
        },
      });
    },
  };
}
