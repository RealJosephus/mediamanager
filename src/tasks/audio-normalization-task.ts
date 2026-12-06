import { md5Guid } from '../core/identity.js';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
import { quoteIdentifier as q } from '../database/model.js';
import { decodeNativeTextBytes, nativeTextBytes } from '../database/native-text.js';
import { idKey } from '../library/records.js';
import { measureLoudness, loudnessTimeoutMs } from '../media-execution/loudness.js';
import { ScheduledTaskWorker } from './refresh-library-task.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { ProbeReadBridge } from '../storage/probe-bridge.js';
import type { ScheduledTaskOperation, ScheduledTaskWorkerOptions } from './refresh-library-task.js';

export const audioNormalizationTaskId = md5Guid('Emby.Server.Implementations.ScheduledTasks.Tasks.AudioNormalizationTask');
const hourTicks = 36000000000n;
const audioType = 'MediaBrowser.Controller.Entities.Audio.Audio';
const albumType = 'MediaBrowser.Controller.Entities.Audio.MusicAlbum';
const collectionType = 'MediaBrowser.Controller.Entities.CollectionFolder';
interface AudioTrack { Id: string; Path: string | null; DateModified: string | null }
type LocalAudioTrack = AudioTrack & { Path: string };
type AudioCandidateRow = { Id: Buffer; Path: Buffer | null; DateModified: Buffer | null };
type AudioCondition = string | ((schema: string) => string);
type AudioDatabase = Pick<PostgresDatabase, 'client' | 'schemaName' | 'rows' | 'updateWhere'>;
type AudioStore = PostgresStore<AudioDatabase>;
interface LoudnessScanOptions { EnableLUFSScan?: boolean }
interface AudioPlayback {
  library: {
    store: AudioStore;
    options: { libraryOptions?: Map<string, LoudnessScanOptions> | Readonly<Record<string, LoudnessScanOptions | undefined>> | null };
    getPhysicalScanRoots(options: { collectionId: string; signal: AbortSignal }): readonly { Id: string }[] | PromiseLike<readonly { Id: string }[]>;
  };
  accessPath(track: LocalAudioTrack): string;
}
interface AudioProbe {
  bridge: Pick<ProbeReadBridge, 'lease'>;
  mediaEncoder: Parameters<typeof measureLoudness>[0];
}
const isLocal = (track: AudioTrack): track is LocalAudioTrack => typeof track.Path === 'string' && track.Path !== '' && !track.Path.includes('://');

async function candidateRows(database: AudioDatabase, buildCondition: AudioCondition, parameters: readonly unknown[], after: Buffer | null): Promise<AudioTrack[]> {
  const schema = q(database.schemaName);
  const condition = typeof buildCondition === 'function' ? buildCondition(schema) : buildCondition;
  const result = await database.client.query<AudioCandidateRow>(
    `SELECT item."Id", item."Path", item."DateModified" FROM ${schema}."BaseItems" item
     WHERE ${condition} AND ($${parameters.length + 1}::bytea IS NULL OR item."Id" > $${parameters.length + 1})
     ORDER BY item."Id" LIMIT 128`, [...parameters, after]);
  return result.rows.map(({ Id, Path, DateModified }) => ({ Id: decodeNativeTextBytes(Id),
    Path: Path == null ? null : decodeNativeTextBytes(Path), DateModified: DateModified == null ? null : decodeNativeTextBytes(DateModified) }));
}

async function* candidates(store: AudioStore, buildCondition: AudioCondition, parameters: readonly unknown[], signal: AbortSignal) {
  let after: Buffer | null = null;
  while (true) {
    const rows = await store.run(database => candidateRows(database, buildCondition, parameters, after), { signal });
    if (!rows.length) return;
    for (const row of rows) yield row;
    after = nativeTextBytes(rows[rows.length - 1].Id);
  }
}

async function albumTracks(store: AudioStore, album: AudioTrack, signal: AbortSignal) {
  const tracks: LocalAudioTrack[] = [];
  for await (const row of candidates(store, schema => `item."Type" = $1 AND (item."ParentId" = $2 OR EXISTS (
      SELECT 1 FROM ${schema}."AncestorIds" ancestor WHERE ancestor."ItemId" = item."Id" AND ancestor."ParentItemId" = $2))`,
  [nativeTextBytes(audioType), nativeTextBytes(album.Id)], signal)) {
    if (isLocal(row)) tracks.push(row);
  }
  return tracks;
}

async function analyzeTracks(playback: AudioPlayback, probe: AudioProbe, tracks: readonly LocalAudioTrack[], album: boolean, signal: AbortSignal) {
  const leases: Awaited<ReturnType<AudioProbe['bridge']['lease']>>[] = [];
  return withCleanup(async () => {
    for (const item of tracks) {
      leases.push(await probe.bridge.lease(playback.accessPath(item), { signal, expiresInMs: loudnessTimeoutMs + 60000 }));
    }
    return measureLoudness(probe.mediaEncoder, leases.map(lease => lease.url), { album, signal });
  }, [async () => {
    const settled = await Promise.allSettled(leases.map(lease => lease.release()));
    const failures = settled.filter(result => result.status === 'rejected').map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, 'Loudness input leases failed to release.');
  }], 'Loudness analysis and input cleanup failed.');
}

async function runAudioNormalization(playback: AudioPlayback, probe: AudioProbe, onError: ScheduledTaskWorkerOptions['onError'],
  { signal, reportProgress }: ScheduledTaskOperation) {
  const { library } = playback;
  const { store } = library;
  const options = library.options.libraryOptions;
  const libraries = await store.run(async database => {
    const collections = await database.rows('BaseItems', { where: { Type: collectionType }, columns: ['Id'] });
    return collections.filter(item => (options instanceof Map ? options.get(idKey(item.Id)) : options?.[idKey(item.Id)])?.EnableLUFSScan);
  }, { signal });
  let completed = 0;
  for (const libraryItem of libraries) {
    const physical = await library.getPhysicalScanRoots({ collectionId: libraryItem.Id, signal });
    const roots = physical.map(root => nativeTextBytes(root.Id));
    const membership = (schema: string) => roots.length ? 'item."TopParentId" = ANY($2::bytea[])'
      : `EXISTS (SELECT 1 FROM ${schema}."AncestorIds" ancestor WHERE ancestor."ItemId" = item."Id" AND ancestor."ParentItemId" = $2)`;
    const parent = roots.length ? roots : nativeTextBytes(libraryItem.Id);
    const pending: { item: AudioTrack; lufs: number | null | undefined }[] = [];
    let nextSave = Date.now() + 300000;
    const save = async () => {
      if (!pending.length) return;
      await store.transaction(async database => {
        for (const { item, lufs } of pending) {
          if (lufs == null) continue;
          await database.updateWhere('BaseItems', { Id: item.Id, Path: item.Path, DateModified: item.DateModified,
            LUFS: null, NormalizationGain: null }, { LUFS: lufs });
        }
      }, { signal });
      pending.length = 0;
    };
    for (const [type, album] of [[albumType, true], [audioType, false]] as const) {
      const filter = (schema: string) => `item."Type" = $1 AND ${membership(schema)} AND item."LUFS" IS NULL AND item."NormalizationGain" IS NULL`
        + (album ? '' : ' AND item."MediaType" = $3');
      const parameters = [nativeTextBytes(type), parent, ...(album ? [] : [nativeTextBytes('Audio')])];
      const total = Number(await store.run(async database => {
        const schema = q(database.schemaName);
        const { rows } = await database.client.query<{ total: bigint }>(`SELECT count(*) AS total FROM ${schema}."BaseItems" item WHERE ${filter(schema)}`, parameters);
        return rows[0].total;
      }, { signal }));
      let scanned = 0;
      for await (const item of candidates(store, filter, parameters, signal)) {
        signal.throwIfAborted();
        const tracks = album ? await albumTracks(store, item, signal) : isLocal(item) ? [item] : [];
        if (tracks.length >= (album ? 2 : 1)) {
          let lufs: number | null | undefined = null;
          try { lufs = await analyzeTracks(playback, probe, tracks, album, signal); }
          catch (error) {
            if (signal.aborted) throw error;
            const code = failureProperty(error, 'code');
            if (typeof code !== 'string' || !['not-found', 'invalid-path', 'permission-denied', 'version-changed'].includes(code)) throw error;
            await onError?.(error);
          }
          pending.push({ item, lufs });
        }
        if (pending.length >= 128 || Date.now() > nextSave) { await save(); nextSave = Date.now() + 300000; }
        reportProgress(100 * (completed + (album ? 0 : 0.5) + Math.min(1, ++scanned / Math.max(total, 1)) / 2) / libraries.length);
      }
      await save();
      nextSave = Date.now() + 300000;
    }
    reportProgress(100 * ++completed / libraries.length);
  }
  reportProgress(100);
}

export class AudioNormalizationTaskWorker extends ScheduledTaskWorker {
  constructor({ playback, probe, ...options }: ScheduledTaskWorkerOptions & { playback: AudioPlayback; probe: AudioProbe }) {
    super({ ...options,
      definition: {
        id: audioNormalizationTaskId, key: 'AudioNormalization', nameKey: 'TaskAudioNormalization', name: 'Audio Normalization',
        descriptionKey: 'TaskAudioNormalizationDescription', description: 'Analyzes audio items for loudness normalization.',
        categoryKey: 'TasksLibraryCategory', category: 'Library',
        defaultTriggers: [{ Type: 'IntervalTrigger', IntervalTicks: 24n * hourTicks }],
      },
      run: operation => runAudioNormalization(playback, probe, options.onError, operation),
    });
  }
}
