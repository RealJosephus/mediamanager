import { randomUUID } from 'node:crypto';
import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { decodeNativeTextBytes } from '../database/native-text.js';
import { onMetadataChanged } from '../metadata/metadata-changed.js';
import { ItemUpdateType } from '../metadata/save-manager.js';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { normalizeProbeFileDate } from '../storage/probe-lifecycle.js';
import { nativeDate } from '../sessions/user-data.js';
import { nativeGuideImage } from './live-tv-identities.js';
import { buildPostgresItemPageQuery } from '../database/postgres-item-query.js';
import { createNativeItemCohort } from './native-item-cohort.js';
import { acquireNativeItemLinkOwner } from './native-item-entity.js';
import { guideChannelId, materializeGuideChannel } from './live-tv-guide-channel.js';
import { withGuideProgramBatch } from './live-tv-guide-store.js';
import { updateLiveItemRepository } from './live-item-repository.js';
import { EMPTY_ID, idKey, libraryError, MIN_DATE } from './records.js';
import { guideImageRows } from './live-tv-guide-images.js';
import { failureProperty } from '../core/operation-failure.js';
import type { LiveTvConfigurationStore } from '../core/live-tv-configuration-store.js';
import type { DomainStore } from '../database/domain-store.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { MetadataImageAssets } from '../metadata/image-assets.js';
import type { GuideArtwork, GuideChannelInfo, GuideClock } from './live-tv-guide-channel.js';
import type { LiveTvGuideImages, GuideImageView } from './live-tv-guide-images.js';
import type { GuideProgramInfo } from './live-tv-guide-program.js';
import type { MetadataExistingImageRow } from '../metadata/images.js';
import type { GuideBatchLibrary, GuideBatchUpdates, GuideContextLoader, GuideProgramContext } from './live-tv-guide-store.js';
import type { LiveRepositoryOwner, LiveRepositoryUpdates } from './live-item-repository.js';
import type { CohortLinkStore } from './native-item-cohort.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';

type Work<Result> = Result | PromiseLike<Result>;
type ActiveRead = ReturnType<LiveTvConfigurationStore['admitRead']>;
type GuideInput = GuideProgramInfo | GuideChannelInfo | null;
type GuideProgress = (progress: number) => void;
export type ChannelReadOptions = { enableCache: boolean; signal: AbortSignal };
type ProgramReadOptions = { signal: AbortSignal; channel?: GuideChannelInfo };
type GuideCleanRow = { Id: Buffer; Ordinal: bigint | number | string; Retained: boolean };
type GuideItemCreation = LiveRepositoryOwner<NativeItemEntity> & GuideBatchLibrary['itemCreation'] & {
  getItemById(id: string): Work<NativeItemEntity | null>;
  createItems(items: NativeItemEntity[], parent: NativeItemEntity, options: { creationIntent: 'library-save' }): Work<unknown>;
};

interface GuideSource {
  name: string;
  getChannels(options: ChannelReadOptions): Work<readonly (GuideChannelInfo | null)[]>;
  getChannelListing?(options: ChannelReadOptions): Work<{ channels: readonly (GuideChannelInfo | null)[]; complete: boolean }>;
  getPrograms(channelId: string | null | undefined, start: string, end: string, options: ProgramReadOptions): Work<Iterable<GuideProgramInfo>>;
}
interface GuideServiceOptions {
  liveTv: Pick<LiveTvConfigurationStore, 'admitRead'>;
  services(): readonly GuideSource[];
  recordingFolders: { reconcile(): Work<void> };
  sources: {
    scanForTunerDeviceChanges(options: { signal: AbortSignal }): Work<unknown>;
    artworkAddress?(address: string): string;
    programEtagPrefix?(programs: Iterable<GuideProgramInfo>): string | undefined;
  };
  library: GuideBatchLibrary & { getInternalLiveTvFolder(): Work<NativeItemEntity> };
  store: Pick<DomainStore<PostgresDatabase>, 'run' | 'transaction' | 'serializeWrites' | 'runBackgroundSession'>;
  itemCreation: GuideItemCreation;
  itemDeletion: {
    deleteItem(item: NativeItemEntity, options: { DeleteFileLocation: false; DeleteFromExternalProvider: false }, user: undefined, notify: boolean): Work<unknown>;
  };
  linkedChildren: CohortLinkStore;
  loadContext: GuideContextLoader;
  updates: GuideBatchUpdates & LiveRepositoryUpdates<NativeItemEntity, GuideProgramContext, MetadataExistingImageRow[]>;
  metadataScanner: { refreshLiveItem(item: NativeItemEntity, options: { ForceSave: true; signal: AbortSignal }): Work<unknown> };
  images: Pick<LiveTvGuideImages, 'preCache'>;
  metadataAssets: Pick<MetadataImageAssets, 'stat'>;
  refreshTimers?(signal: AbortSignal): Work<unknown>;
  refreshSeriesTimers?(signal: AbortSignal): Work<unknown>;
  now?: GuideClock;
  onError?(cause: unknown): unknown;
}

const time = (value: ReturnType<GuideClock>) => new Date(value instanceof Date ? value.getTime() : value);
const offset = (value: ReturnType<GuideClock>, milliseconds: number) => new Date(time(value).getTime() + milliseconds).toISOString();
const remoteImageFields: readonly (keyof GuideArtwork)[] = ['ImageUrl', 'ThumbImageUrl', 'LogoImageUrl', 'BackdropImageUrl'];
function sanitizeRemoteImageUrl(value: string | null | undefined, sources: GuideServiceOptions['sources']) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  const allowed = [];
  for (const part of value.split('|')) {
    try {
      const { protocol, username, password } = new URL(part.trim());
      if ((protocol === 'http:' || protocol === 'https:') && !username && !password) {
        allowed.push(sources.artworkAddress?.(part) ?? nativeGuideImage(part));
      }
    } catch { /* Invalid remote image address. */ }
  }
  return allowed.length ? allowed.join('|') : null;
}
function sanitizeExternalImageUrls(info: GuideProgramInfo, sources: GuideServiceOptions['sources']): GuideProgramInfo;
function sanitizeExternalImageUrls(info: GuideChannelInfo | null, sources: GuideServiceOptions['sources']): GuideChannelInfo | null;
function sanitizeExternalImageUrls(info: GuideInput, sources: GuideServiceOptions['sources']): GuideInput {
  if (!info || typeof info !== 'object') return info;
  let sanitized: GuideChannelInfo | GuideProgramInfo | undefined;
  const fields = /^https?:/iu.test(info.ImagePath ?? '') ? [...remoteImageFields, 'ImagePath'] as const : remoteImageFields;
  for (const field of fields) {
    if (!Object.hasOwn(info, field)) continue;
    const next = sanitizeRemoteImageUrl(info[field], sources);
    if (next !== info[field]) {
      sanitized ??= { ...info };
      sanitized[field] = next;
    }
  }
  return sanitized ?? info;
}

/** Guide refresh keeps captured channels, program membership and stale-item
 * selection in SQL. Recording timer executors are outside this service. */
export class LiveTvGuideService {
  #lifetime = new AbortController();
  #work = new Set<Promise<void>>();
  #closing: Promise<void> | undefined;

  declare readonly liveTv: GuideServiceOptions['liveTv'];
  declare readonly services: GuideServiceOptions['services'];
  declare readonly recordingFolders: GuideServiceOptions['recordingFolders'];
  declare readonly sources: GuideServiceOptions['sources'];
  declare readonly library: GuideServiceOptions['library'];
  declare readonly store: GuideServiceOptions['store'];
  declare readonly itemCreation: GuideServiceOptions['itemCreation'];
  declare readonly itemDeletion: GuideServiceOptions['itemDeletion'];
  declare readonly linkedChildren: GuideServiceOptions['linkedChildren'];
  declare readonly loadContext: GuideServiceOptions['loadContext'];
  declare readonly updates: GuideServiceOptions['updates'];
  declare readonly metadataScanner: GuideServiceOptions['metadataScanner'];
  declare readonly images: GuideServiceOptions['images'];
  declare readonly metadataAssets: GuideServiceOptions['metadataAssets'];
  declare readonly refreshTimers: GuideServiceOptions['refreshTimers'];
  declare readonly now: GuideClock;
  declare readonly onError: NonNullable<GuideServiceOptions['onError']>;

  constructor({ liveTv, services, recordingFolders, sources, library, store, itemCreation, itemDeletion,
    linkedChildren, loadContext, updates, metadataScanner, images, metadataAssets, refreshTimers, refreshSeriesTimers,
    now = () => new Date(), onError = () => {} }: Partial<GuideServiceOptions> = {}) {
    if (typeof liveTv?.admitRead !== 'function' || typeof services !== 'function'
      || typeof recordingFolders?.reconcile !== 'function' || typeof sources?.scanForTunerDeviceChanges !== 'function'
      || typeof library?.getInternalLiveTvFolder !== 'function' || !store || !itemCreation || !itemDeletion
      || !linkedChildren || typeof loadContext !== 'function' || !updates
      || typeof metadataScanner?.refreshLiveItem !== 'function' || typeof images?.preCache !== 'function'
      || typeof metadataAssets?.stat !== 'function') {
      throw new TypeError('Guide refresh requires live providers, SQL ownership, mapped images and repository lifecycles.');
    }
    Object.assign(this, { liveTv, services, recordingFolders, sources, library, store, itemCreation, itemDeletion,
      linkedChildren, loadContext, updates, metadataScanner, images, metadataAssets, refreshTimers: refreshTimers ?? refreshSeriesTimers, now, onError });
  }

  #report(cause: unknown) { try { void Promise.resolve(this.onError(cause)).catch(() => {}); } catch { /* Logging cannot change the refresh boundary. */ } }

  refresh({ signal, reportProgress }: { signal?: AbortSignal; reportProgress?: GuideProgress } = {}) {
    if (typeof reportProgress !== 'function') return Promise.reject(new TypeError('Guide refresh requires progress reporting.'));
    if (this.#lifetime.signal.aborted) return Promise.reject(libraryError(503, 'Guide refresh is closing.'));
    let combined: AbortSignal;
    try { combined = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal; }
    catch (error) { return Promise.reject(error); }
    const access = this.liveTv.admitRead();
    const pending = Promise.resolve().then(() => this.#refresh(access, combined, reportProgress)).finally(() => access.release());
    this.#work.add(pending);
    const finished = () => this.#work.delete(pending); pending.then(finished, finished);
    return pending;
  }

  async #fileInfo(identity: string) {
    try {
      const file = await this.metadataAssets.stat(identity);
      return { FullName: file.Path ?? identity, DateModified: file.modified ? nativeDate(normalizeProbeFileDate(file.modified)) : MIN_DATE };
    } catch (cause) {
      const code = failureProperty(cause, 'code');
      if (typeof code !== 'string' || !['not-found', 'ENOENT', 'ENOTDIR'].includes(code)) throw cause;
      return { FullName: identity, DateModified: MIN_DATE };
    }
  }

  async #channel(info: GuideChannelInfo | null, serviceName: string, parent: NativeItemEntity, signal: AbortSignal) {
    const sanitized = sanitizeExternalImageUrls(info, this.sources)!;
    const existing = await this.itemCreation.getItemById(guideChannelId(serviceName, sanitized.Id));
    const result = await materializeGuideChannel(sanitized, { existing, serviceName, parent, now: this.now,
      getImageFileInfo: identity => this.#fileInfo(identity) });
    if (result.isNew) await this.itemCreation.createItems([result.item], parent, { creationIntent: 'library-save' });
    else if (result.isUpdated) await this.#updateChannel(result.item, signal);
    return result.item;
  }

  #updateChannel(item: NativeItemEntity, signal: AbortSignal) {
    const images = guideImageRows(item);
    return updateLiveItemRepository(item, { ...this, updateReason: ItemUpdateType.MetadataImport, signal, includeChildren: false, images });
  }

  async #channelPrograms(service: GuideSource, channel: NativeItemEntity, signal: AbortSignal, seen: string,
    session: PostgresDatabase, days: number, maxCacheDate: string, channelInfo: GuideChannelInfo | null | undefined) {
    const start = offset(this.now(), -3600000), end = offset(start, days * 86400000);
    const programs = await service.getPrograms(channel.ExternalId, start, end, channelInfo ? { signal, channel: channelInfo } : { signal });
    signal.throwIfAborted();
    const loaded = await this.loadContext(channel.Id, { draft: channel });
    try {
      await withGuideProgramBatch({ ...this, channel, programEtagPrefix: this.sources.programEtagPrefix?.(programs),
        metadataChanged: async item => onMetadataChanged(item, await loaded.parentalRating(item)), now: this.now }, async batch => {
        try {
          for (const info of programs) await batch.consume(sanitizeExternalImageUrls(info, this.sources));
          batch.seal();
          await batch.saveNew({ signal });
          if (batch.counts.new) {
            const view = batch.newView;
            try { await this.images.preCache(view, maxCacheDate); } finally { await view.release(); }
          }
          await batch.saveUpdated({ signal });
          if (batch.counts.updated) {
            const view = batch.updatedView;
            try { await this.images.preCache(view, maxCacheDate); } finally { await view.release(); }
          }
          const flags = batch.flags;
          for (const [field, flag] of [['IsMovie', 'isMovie'], ['IsNews', 'isNews'], ['IsSports', 'isSports'], ['IsSeries', 'isSeries']] as const) channel[field] = flags[flag];
          if (flags.isKids && !channel.Tags.some(value => ordinalIgnoreCaseEquals(value, 'Kids'))) channel.Tags = [...channel.Tags, 'Kids'];
          await this.#updateChannel(channel, signal);
          await this.metadataScanner.refreshLiveItem(channel, { ForceSave: true, signal });
        } finally {
          const plan = batch.seenPlan;
          await session.client.query(`INSERT INTO ${seen}("Key") SELECT DISTINCT ${nativeTextSql(session.schemaName).guidKey('source."Id"')}
            FROM (${plan.text}) source ON CONFLICT DO NOTHING`, [...plan.values]);
        }
      });
    } finally { await loaded.dispose(); }
  }

  async #service(service: GuideSource, access: ActiveRead, signal: AbortSignal, progress: GuideProgress,
    seenChannels: string, seenPrograms: string, session: PostgresDatabase) {
    progress(10);
    const options = { enableCache: false, signal };
    const { channels: incoming, complete } = service.getChannelListing
      ? await service.getChannelListing(options) : { channels: await service.getChannels(options), complete: true };
    signal.throwIfAborted();
    const incomingById = new Map<string | null, GuideChannelInfo | null>();
    for (const info of incoming) {
      const channelKey = info?.Id == null ? null : ordinalIgnoreCaseKey(info.Id);
      if (!incomingById.has(channelKey)) incomingById.set(channelKey, info);
    }
    const parent = await this.library.getInternalLiveTvFolder(), parentOwner = acquireNativeItemLinkOwner(parent);
    let channels: GuideImageView | undefined, errors = !complete, ordinal = 0n;
    try {
      channels = await createNativeItemCohort({ linkedChildren: this.linkedChildren,
        resolveLiveItem: id => this.itemCreation.getCachedItemById(id) });
      for (const [index, info] of incoming.entries()) {
        signal.throwIfAborted();
        try { await channels.capture(await this.#channel(info, service.name, parent, signal), { ordinal: ++ordinal }); }
        catch (cause) { signal.throwIfAborted(); errors = true; this.#report(cause); }
        progress(10 + 5 * ((index + 1) / incoming.length));
      }
      progress(15);
      // Native GetGuideDays is evaluated even when every channel failed.
      const configuration = (await access.getConfiguration())!;
      const rawDays = configuration.GuideDays;
      const guideDays = rawDays == null || !Number.isFinite(Number(rawDays)) ? 7 : Math.max(1, Math.min(14, Number(rawDays)));
      const maxCacheDate = offset(this.now(), 2 * 86400000);
      let completed = 0;
      for (let after = 0n; ;) {
        const page = await channels.page({ after, limit: 128 });
        try {
          if (!page.entries.length) break;
          for (const entry of page.entries) {
            signal.throwIfAborted();
            await session.client.query(`INSERT INTO ${seenChannels} VALUES($1) ON CONFLICT DO NOTHING`, [idKey(entry.item.Id)]);
            const channelKey = entry.item.ExternalId == null ? null : ordinalIgnoreCaseKey(entry.item.ExternalId);
            try { await this.#channelPrograms(service, entry.item, signal, seenPrograms, session, guideDays, maxCacheDate, incomingById.get(channelKey)); }
            catch (cause) { signal.throwIfAborted(); errors = true; this.#report(cause); }
            progress(15 + 85 * (++completed / incoming.length));
          }
          after = page.entries.at(-1)!.Ordinal;
        } finally { await page.release(); }
      }
      progress(100); return errors;
    } finally {
      try { await channels?.release(); } finally { parentOwner.release(); await this.linkedChildren.flushReleases(); }
    }
  }

  async #clean(type: 'LiveTvChannel' | 'LiveTvProgram', seen: string, signal: AbortSignal, progress: GuideProgress, session: PostgresDatabase) {
    const table = q('mm_guide_clean_' + randomUUID().replaceAll('-', ''));
    const plan = buildPostgresItemPageQuery(session, { includeitemtypes: [type] }, { includeOrdinal: true });
    const key = nativeTextSql(session.schemaName).guidKey;
    let failed = false, primary: unknown;
    try {
      await session.client.query(`CREATE TEMP TABLE ${table} AS SELECT source."__ordinal" AS "Ordinal",source."Id",
        EXISTS(SELECT 1 FROM ${seen} seen WHERE seen."Key"=${key('source."Id"')}) AS "Retained" FROM (${plan.text}) source
        WHERE source."Id" IS NOT NULL`, [...plan.values]);
      const total = BigInt((await session.client.query<{ count: bigint | number | string }>(`SELECT count(*) AS count FROM ${table}`)).rows[0].count);
      let completed = 0n;
      for (let after = 0n; ;) {
        const rows = (await session.client.query<GuideCleanRow>(`/* guide-clean-page */ SELECT * FROM ${table} WHERE "Ordinal">$1 ORDER BY "Ordinal" LIMIT 128`, [after])).rows;
        if (!rows.length) break;
        for (const row of rows) {
          signal.throwIfAborted();
          const id = decodeNativeTextBytes(row.Id, 'runtime');
          if (idKey(id) === idKey(EMPTY_ID)) continue;
          if (!row.Retained) await this.itemCreation.withItem(id, item => item && this.itemDeletion.deleteItem(item,
            { DeleteFileLocation: false, DeleteFromExternalProvider: false }, undefined, false));
          progress(100 * Number(++completed) / Number(total));
        }
        after = BigInt(rows.at(-1)!.Ordinal);
      }
    } catch (error) { failed = true; primary = error; throw error; }
    finally {
      try { await session.client.query(`DROP TABLE IF EXISTS ${table}`); }
      catch (cause) {
        session.discardConnection(cause);
        if (failed) throw new AggregateError([primary, cause], String(failureProperty(primary, 'message') ?? 'Guide cleanup failed.'), { cause: primary });
        throw cause;
      }
    }
  }

  async #refresh(access: ActiveRead, signal: AbortSignal, progress: GuideProgress) {
    await this.recordingFolders.reconcile();
    await this.sources.scanForTunerDeviceChanges({ signal });
    const services = this.services();
    await this.store.runBackgroundSession('guide', async session => {
      if (session.inTransaction) throw new TypeError('Guide refresh must own an autocommit SQL session.');
      const suffix = randomUUID().replaceAll('-', ''), seenChannels = q('mm_guide_channels_' + suffix), seenPrograms = q('mm_guide_programs_' + suffix);
      let failed = false, primary: unknown;
      try {
        await session.client.query(`CREATE TEMP TABLE ${seenChannels}("Key" text PRIMARY KEY);CREATE TEMP TABLE ${seenPrograms}("Key" text PRIMARY KEY)`);
        let clean = true;
        for (const [index, service] of services.entries()) {
          signal.throwIfAborted();
          try { clean = !(await this.#service(service, access, signal, value => progress(value / services.length), seenChannels, seenPrograms, session)) && clean; }
          catch (cause) { signal.throwIfAborted(); clean = false; this.#report(cause); }
          progress(100 * ((index + 1) / services.length));
        }
        if (clean) {
          await this.#clean('LiveTvChannel', seenChannels, signal, progress, session);
          await this.#clean('LiveTvProgram', seenPrograms, signal, progress, session);
        }
        progress(100);
      } catch (error) { failed = true; primary = error; throw error; }
      finally {
        try { await session.client.query(`DROP TABLE IF EXISTS ${seenChannels};DROP TABLE IF EXISTS ${seenPrograms}`); }
        catch (cause) {
          session.discardConnection(cause);
          if (failed) throw new AggregateError([primary, cause], String(failureProperty(primary, 'message') ?? 'Guide cleanup failed.'), { cause: primary });
          throw cause;
        }
      }
    }, { signal });
    signal.throwIfAborted();
    await this.refreshTimers?.(signal);
  }

  close() {
    this.#lifetime.abort();
    return this.#closing ??= (async () => { while (this.#work.size) await Promise.allSettled([...this.#work]); })();
  }
}
