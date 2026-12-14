import { createHash, randomUUID } from 'node:crypto';
import { ScheduledTaskWorker } from '@mediamanager/plugin-sdk/tasks/refresh-library-task';
import type {
  PluginActivationContext,
  PluginMediaAnalysisCapability,
  PluginMediaSegmentsCapability,
  PluginStateStore,
} from '@mediamanager/plugin-sdk/plugin-context';
import { chapterIntervals, recurringInterval } from './detection.js';
import type { FingerprintWindow, SegmentChapter, SegmentKind } from './detection.js';
import { rollingCredits } from './rolling-credits.js';
import type { CreditFrames } from './rolling-credits.js';

const name = 'MediaManager Intro and Credits';
const movie = 'MediaBrowser.Controller.Entities.Movies.Movie',
  episode = 'MediaBrowser.Controller.Entities.TV.Episode';
const second = 10000000n;

interface SegmentItem {
  Id: string;
  Type: string | null;
  Path: string | null;
  SeasonId: string | null;
  IndexNumber: number | null;
  RunTimeTicks: bigint | null;
  DateModified: string | null;
  IsVirtualItem: boolean;
}
type PlayableSegmentItem = SegmentItem & { Path: string; RunTimeTicks: bigint };
type TaskOptions = Omit<NonNullable<ConstructorParameters<typeof ScheduledTaskWorker>[0]>, 'definition' | 'run'>;

interface SegmentAnalysisOperation {
  signal: AbortSignal;
  reportProgress(value: number): unknown;
}

interface SegmentAnalysisServices {
  stateStore: PluginStateStore;
  mediaSegments: PluginMediaSegmentsCapability;
  mediaAnalysis?: PluginMediaAnalysisCapability;
  onAnalysisError(error: unknown): unknown;
}

function playable(item: SegmentItem): item is PlayableSegmentItem {
  return Boolean(item.Path && item.RunTimeTicks);
}

function hasNonEmptyGuid(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.length > 0 && !/^0{32}$/u.test(value.replaceAll('-', ''));
}

function normalizedItemKey(id: string): string {
  return id.replaceAll('-', '').toLowerCase();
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
  const { stateStore, mediaSegments, mediaAnalysis } = services;
  const readSegmentFingerprint = mediaAnalysis?.readFingerprint;
  const readSegmentCreditFrames = mediaAnalysis?.readCreditFrames;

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

  const cachedKeys = await stateStore.keys();
  if (cachedKeys.length) {
    const existing = await mediaSegments.existingItemIds(cachedKeys, { signal });
    await stateStore.prune(existing);
  }

  const targetTypes = [movie, episode] as const;
  let afterId: string | undefined, count = 0;
  const total = await mediaSegments.countAnalyzableItems(targetTypes, { signal });
  while (true) {
    signal.throwIfAborted();
    const page = await mediaSegments.listAnalyzableItems(targetTypes, { afterId, limit: 32, signal });
    if (!page.length) break;
    for (const item of page) {
      signal.throwIfAborted();
      reportProgress(Math.min(100, (100 * count++) / Math.max(1, total)));
      if (!playable(item) || !(await mediaSegments.providerEnabled(item.Id, name))) continue;
      const held = await mediaSegments.heldTypes(item.Id, signal);
      if (held.has(4) && held.has(5)) continue;
      const chapters = await mediaSegments.listItemChapters(item.Id, { signal });
      const nativeChapters = chapters.map(readChapter);
      const candidates = chapterIntervals(nativeChapters, item.RunTimeTicks).filter((s) => !held.has(s.Type));
      const references: PlayableSegmentItem[] = [];
      const { SeasonId: seasonId, IndexNumber: indexNumber } = item;
      if (readSegmentFingerprint && item.Type === episode && hasNonEmptyGuid(seasonId) && indexNumber != null) {
        // Neighbouring episodes are more likely to share a theme after a mid-season change.
        const peers = await mediaSegments.listSeasonPeerItems(
          { SeasonId: seasonId, Type: episode, IndexNumber: indexNumber },
          { limit: 12, signal },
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
                1,
                Boolean(readSegmentFingerprint),
                Boolean(readSegmentCreditFrames),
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
      const stateKey = normalizedItemKey(item.Id);
      if ((await stateStore.get(stateKey)) === signature) continue;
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
      if (readSegmentCreditFrames && !held.has(4) && !candidates.some((c) => c.Type === 4)) {
        const { duration } = windowFor(item, 4);
        if (duration >= 22) {
          const start = Number(item.RunTimeTicks) / Number(second) - duration;
          try {
            const sample = await readSegmentCreditFrames(item, start, duration, signal) as CreditFrames;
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
        const stillExists = await mediaSegments.existingItemIds([item.Id], { signal });
        if (stillExists.size) await stateStore.set(stateKey, signatureFor(finalHeld));
      }
    }
    afterId = page[page.length - 1].Id;
  }
  reportProgress(100);
}

export async function activate(context: PluginActivationContext) {
  context.onReady(async capabilities => {
    const mediaSegments = capabilities.mediaSegments;
    const mediaAnalysis = capabilities.mediaAnalysis;
    if (!mediaSegments) return;
    // The global segment scan and this provider's existing task share the same analysis cache.
    let tail = Promise.resolve();
    const extractMissing = (operation: SegmentAnalysisOperation) => {
      const work = tail.then(() => {
        operation.signal.throwIfAborted();
        return scanSegments({ stateStore: context.stateStore, mediaSegments, mediaAnalysis, onAnalysisError: context.logger.warn }, operation);
      });
      tail = work.catch(() => {});
      return work;
    };
    await context.register('mediaSegment', { name, extractMissing });
    if (
      mediaAnalysis?.canReadPublishedIntroSkipper &&
      (await mediaSegments.hasPublishedProvider('Intro Skipper'))
    ) {
      await context.register('mediaSegment', { name: 'Intro Skipper' });
    }
    await context.register('task', {
      create(options: TaskOptions) {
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
          run: extractMissing,
        };
        return new ScheduledTaskWorker(workerOptions);
      },
    });
  });
}
