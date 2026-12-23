import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { getSchedulePrograms } from './programs.js';
import { fields, optionalResponseText, requiredFields, responseArray, responseText } from './response.js';
import { removeSchedulesDirectArtworkToken, schedulesDirectArtworkUrl } from './countries.js';
import type { ListingsArtworkRequest, ListingsDate, ListingsProviderInfo, ListingsRequest } from '@mediamanager/plugin-sdk/live-tv/listings-provider-types';
import type { StorageFileSystem } from '@mediamanager/plugin-sdk/storage/files';

export interface SchedulesDirectImagePolicy {
  readonly tokenGeneration?: number;
  getCountries?(signal?: AbortSignal): Promise<Buffer>;
  canDownloadImage?(url: string): boolean | PromiseLike<boolean>;
  reportImageSuccess?(url: string): unknown;
  reportImageFailure?(url: string, error: unknown): boolean | PromiseLike<boolean>;
  isImageDailyLimitActive(): boolean | PromiseLike<boolean>;
  isMetadataDailyLimitActive?(): boolean | PromiseLike<boolean>;
  markImageLimit?(): unknown;
  markMetadataLimit?(): unknown;
}

export interface SchedulesDirectOptions {
  fetch?: typeof globalThis.fetch;
  now?(): number;
  fileSystem?: Pick<StorageFileSystem, 'mkdir' | 'readFile' | 'writeFile' | 'rename' | 'unlink' | 'readdir'>;
  imagePolicy?: SchedulesDirectImagePolicy;
  userAgent?: string;
  cachePath?: string | null;
}

interface PendingRequest {
  pending: Promise<unknown>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
  expires: number;
}

interface ScheduleRequestOptions extends ListingsRequest {
  method?: string;
  body?: unknown;
  retry?: boolean;
}

const api = 'https://json.schedulesdirect.org/20141201';
const day = 86400000;
const maxResponseBytes = 32 * 1024 * 1024;
const safeName = (value: string) => value.replace(/[^A-Za-z0-9]/g, '_');
const equal = (a: unknown, b: unknown) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const authError = () => Object.assign(new Error('Could not authenticate with Schedules Direct'), { status: 401 });
function required(value: string | null | undefined, name: string): string {
  if (value == null || value === '') throw Object.assign(new Error("Value cannot be null or empty. (Parameter '" + name + "')"), { status: 400 });
  return value;
}

async function waitForRequest<Key>(cache: Map<Key, PendingRequest>, key: Key, entry: PendingRequest, signal?: AbortSignal): Promise<unknown> {
  entry.waiters++;
  let onAbort: (() => void) | undefined;
  try {
    if (!signal) return await entry.pending;
    const canceled = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    return await Promise.race([entry.pending, canceled]);
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    if (--entry.waiters === 0 && !entry.settled) {
      if (cache.get(key) === entry) cache.delete(key);
      entry.controller.abort();
    }
  }
}

async function readResponseText(response: Response, signal: AbortSignal): Promise<string> {
  const tooLarge = () => Object.assign(new Error('Schedules Direct response exceeds the maximum supported size.'), { httpStatus: 502 });
  try {
    if (Number(response.headers.get('content-length')) > maxResponseBytes) throw tooLarge();
    const chunks: Uint8Array[] = [];
    let length = 0;
    const body: ReadableStream<Uint8Array> | null = response.body;
    for await (const chunk of body ?? []) {
      signal.throwIfAborted();
      length += chunk.byteLength;
      if (length > maxResponseBytes) throw tooLarge();
      chunks.push(chunk);
    }
    return new TextDecoder().decode(Buffer.concat(chunks, length));
  } finally { await response.body?.cancel().catch(() => {}); }
}

export function createSchedulesDirectProvider(options: SchedulesDirectOptions = {}) {
  const { fetch: fetchImpl = globalThis.fetch, now = Date.now, fileSystem, imagePolicy, userAgent = 'MediaManager' } = options;
  const tokens = new Map<string, PendingRequest>();
  const statusCache = new Map<string | null | undefined, PendingRequest>();
  const retryTimes = new Map<string, number>();
  const loginAfterByAccount = new Map<string, number>();
  const metadataUntilByAccount = new Map<string, number>();
  let offlineUntil = 0, tokenGeneration = imagePolicy?.tokenGeneration;
  const accountKey = (account: string | null | undefined) => account?.trim().toLowerCase() ?? '';
  const accountLoginAfter = (account: string | null | undefined) => loginAfterByAccount.get(accountKey(account)) ?? 0;
  const accountMetadataUntil = (account: string | null | undefined) => metadataUntilByAccount.get(accountKey(account)) ?? 0;
  const setAccountLoginAfter = (account: string | null | undefined, until: number) => {
    const key = accountKey(account);
    loginAfterByAccount.set(key, Math.max(loginAfterByAccount.get(key) ?? 0, until));
  };
  const setAccountMetadataUntil = (account: string | null | undefined, until: number) => {
    const key = accountKey(account);
    metadataUntilByAccount.set(key, Math.max(metadataUntilByAccount.get(key) ?? 0, until));
  };
  async function applyCode(code: unknown, account?: string | null): Promise<void> {
    if ([4001, 4002, 4003, 4005, 4007, 4008, 4010].some(value => value === code)) setAccountLoginAfter(account, Infinity);
    else if (code === 3000) offlineUntil = Math.max(offlineUntil, now() + 3600000);
    else if (code === 3001 || code === 4004) setAccountLoginAfter(account, now() + 1800000);
    else if (code === 4009) setAccountLoginAfter(account, now() + day);
    if (code === 4009 || code === 4010) {
      setAccountMetadataUntil(account, (Math.floor(now() / day) + 1) * day);
      await imagePolicy?.markMetadataLimit?.();
    }
    if ([4009, 4010, 5002, 5003, 5004].some(value => value === code)) await imagePolicy?.markImageLimit?.();
    if (offlineUntil > now()) tokens.clear();
    else if (accountLoginAfter(account) > now() && account != null) tokens.delete(account);
  }
  async function request(info: ListingsProviderInfo | null, route: string,
    { method = 'GET', body, signal, retry = true }: ScheduleRequestOptions = {}, accountOverride?: string | null): Promise<unknown> {
    const account = accountOverride ?? info?.Username;
    const token = route === '/token' ? null : await getToken(info, signal);
    if (!token && route !== '/token' && route !== '/status') throw authError();
    const timeout = AbortSignal.timeout(100000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetchImpl(api + route, {
      method, signal: requestSignal, redirect: 'error',
      headers: { 'User-Agent': userAgent, ...(token ? { token: String(token) } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const bytes = await readResponseText(response, requestSignal);
    let value: unknown;
    try { value = bytes ? JSON.parse(bytes) : null; }
    catch (error) { if (response.ok) throw error; }
    const code = fields(value).code;
    if (response.ok && (!code || route === '/schedules')) return value;
    await applyCode(code, account);
    if (route !== '/token' && retry && response.status < 500 && ([1004, 1010, 4006].some(value => value === code) || response.status === 403 && code == null)) {
      if (account != null) tokens.delete(account); else tokens.clear();
      return request(info, route, { method, body, signal, retry: false }, account);
    }
    throw Object.assign(new Error('Schedules Direct request failed (' + response.status + ')'), { httpStatus: response.status, sdCode: code });
  }
  async function getToken(info: ListingsProviderInfo | null, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    if (tokenGeneration !== imagePolicy?.tokenGeneration) { tokens.clear(); tokenGeneration = imagePolicy?.tokenGeneration; }
    if (!info?.Username?.trim() || !info.Password || now() < Math.max(accountLoginAfter(info.Username), offlineUntil)) return null;
    const account = info.Username;
    let entry = tokens.get(account);
    if (!entry || entry.expires <= now()) {
      const controller = new AbortController();
      const password = createHash('sha1').update(info.Password.replace(/[^\x00-\x7f]/gu, '?'), 'ascii').digest('hex');
      const pending = request(null, '/token', { method: 'POST', body: { username: info.Username, password }, signal: controller.signal }, account)
        .then(value => {
          const result = fields(value);
          if (result.message !== 'OK' || typeof result.token !== 'string' || !result.token) throw authError();
          return result.token;
        });
      const active: PendingRequest = { pending, controller, waiters: 0, settled: false, expires: now() + 20 * 3600000 };
      entry = active;
      tokens.set(account, active);
      pending.then(() => { active.settled = true; }, (error: unknown) => {
        active.settled = true;
        if (tokens.get(account) === active) tokens.delete(account);
        const status = fields(error).httpStatus;
        if (Number(status) >= 400 && Number(status) < 500) setAccountLoginAfter(account, now() + 1800000);
      });
    }
    return waitForRequest(tokens, account, entry, signal);
  }
  async function online(info: ListingsProviderInfo | null, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const account = info?.Username;
    let entry = statusCache.get(account);
    if (offlineUntil <= now() && (!entry || entry.expires <= now())) {
      const controller = new AbortController();
      const pending = request(info, '/status', { signal: controller.signal }).catch(() => {
        controller.signal.throwIfAborted();
        return null;
      });
      const active: PendingRequest = { pending, controller, waiters: 0, settled: false, expires: now() + 600000 };
      entry = active;
      statusCache.set(account, active);
      const settle = () => { active.settled = true; };
      void pending.then(settle, settle);
    }
    const status = entry && await waitForRequest(statusCache, account, entry, signal);
    signal?.throwIfAborted();
    const systemStatus = fields(status).systemStatus;
    if (systemStatus != null && responseArray(systemStatus).some(value => equal(requiredFields(value, 'status').status, 'Offline')) && offlineUntil <= now()) offlineUntil = now() + 3600000;
    if (offlineUntil > now()) throw new Error('Schedules Direct reports that the service is offline.');
    return status;
  }
  const cacheDirectory = (kind: string, id: string): string => {
    const cachePath = options.cachePath;
    if (typeof cachePath !== 'string') throw new TypeError('Schedules Direct requires a cache path.');
    return path.join(cachePath, 'schedulesdirect', kind, safeName(id));
  };
  const cacheName = (kind: string, id: string, key: string) => path.join(cacheDirectory(kind, id), safeName(key) + '.json');
  const readCache = async (file: string): Promise<unknown> => {
    if (!fileSystem) return null;
    try { return JSON.parse(await fileSystem.readFile(file, 'utf8')); }
    catch { return null; }
  };
  const writeCache = async (file: string, value: unknown): Promise<void> => {
    if (!fileSystem) return;
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
      await fileSystem.mkdir(path.dirname(file), { recursive: true });
      await fileSystem.writeFile(temporary, JSON.stringify(value));
      await fileSystem.rename(temporary, file);
    } catch { await fileSystem.unlink(temporary).catch(() => {}); }
  };
  async function pruneScheduleCache(station: string, dates: readonly string[]): Promise<void> {
    if (!fileSystem) return;
    const directory = cacheDirectory('schedules', station);
    const keep = new Set(dates.map(date => safeName(date) + '.json'));
    try {
      for (const entry of await fileSystem.readdir(directory, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.json') && !keep.has(entry.name)) {
          await fileSystem.unlink(path.join(directory, entry.name));
        }
      }
    } catch { /* As with cache writes, a filesystem error must not discard a covered guide. */ }
  }
  async function authorized(info: ListingsProviderInfo, signal?: AbortSignal) {
    const token = await getToken(info, signal);
    if (!token) throw authError();
    const status = await online(info, signal);
    return { status };
  }
  return {
    name: 'Schedules Direct', type: 'SchedulesDirect', setupPage: 'schedules-direct',
    artworkHosts: ['schedulesdirect.org'],
    artworkCredential: 'token',
    canDownloadImage(url: string) { return imagePolicy?.canDownloadImage?.(url) ?? true; },
    reportImageSuccess(url: string) { return imagePolicy?.reportImageSuccess?.(url); },
    reportImageFailure(url: string, error: unknown) { return imagePolicy?.reportImageFailure?.(url, error) ?? false; },
    async downloadArtwork(url: string, accounts: readonly ListingsProviderInfo[], { signal, download }: ListingsArtworkRequest) {
      const artwork = schedulesDirectArtworkUrl(url);
      let token: string | undefined;
      if (artwork) {
        const id = /^#listing=([a-f0-9]{32})$/iu.exec(artwork.hash)?.[1];
        if (artwork.hash && !id) throw Object.assign(new Error('Invalid artwork listing identity.'), { code: 'http-error', status: 400 });
        for (const info of accounts) {
          if (id && !equal(info.Id, id)) continue;
          const current = await getToken(info, signal);
          if (typeof current === 'string' && current) { token = current; break; }
        }
      }
      const response = await download(token, signal);
      if ('json' in response) {
        throw Object.assign(new Error('Schedules Direct did not return an image.'), {
          code: 'http-error', status: response.status, sdCode: fields(response.json).code,
        });
      }
      return response;
    },
    async validate(info: ListingsProviderInfo, validateLogin: boolean, validateListings: boolean, { signal }: ListingsRequest = {}) {
      offlineUntil = 0;
      loginAfterByAccount.delete(accountKey(info.Username));
      statusCache.delete(info.Username);
      if (info.Username != null) tokens.delete(info.Username);
      if (validateLogin) {
        required(info.Username, 'info.Username'); required(info.Password, 'info.Password');
        if (!await getToken(info, signal)) throw authError();
      }
      await online(info, signal);
      if (validateListings) {
        const id = required(info.ListingsId, 'info.ListingsId');
        if (!await getToken(info, signal)) throw authError();
        const result = await request(info, '/lineups', { signal }).catch((error: unknown) => { if (fields(error).httpStatus !== 400) throw error; });
        const lineups = fields(result).lineups;
        if (lineups == null || !responseArray(lineups).some(lineup => equal(requiredFields(lineup, 'lineup').lineup, id))) {
          await request(info, '/lineups/' + encodeURIComponent(id), { method: 'PUT', signal });
        }
      }
    },
    async getLineups(info: ListingsProviderInfo, country: string | null | undefined, location: string | null | undefined, { signal }: ListingsRequest = {}) {
      await authorized(info, signal);
      const params = new URLSearchParams({ country: country ?? '', postalcode: location ?? '' });
      const headends = await request(info, '/headends?' + params, { signal });
      return responseArray(headends ?? []).flatMap(headend => responseArray(requiredFields(headend, 'lineups').lineups ?? []).map(value => {
        const lineup = requiredFields(value, 'name');
        return { Name: optionalResponseText(lineup.name)?.trim() ? lineup.name : lineup.lineup,
          Id: optionalResponseText(lineup.lineup)?.trim() ? lineup.lineup : optionalResponseText(lineup.uri)?.split('/').at(-1) };
      }));
    },
    async getChannels(info: ListingsProviderInfo, { signal }: ListingsRequest = {}) {
      if (!info.ListingsId) return [];
      const { status } = await authorized(info, signal);
      const lineups = fields(status).lineups;
      const activeLineup = lineups == null ? undefined : responseArray(lineups).find(value => {
        const lineup = requiredFields(value, 'lineup');
        return equal(lineup.lineup ?? lineup.ID, info.ListingsId);
      });
      const modified = fields(activeLineup).modified;
      const filename = modified ? cacheName('lineups', info.ListingsId,
        new Date(typeof modified === 'number' ? modified : String(modified)).toISOString().slice(0, 19).replace(/\D/gu, '')) : undefined;
      let lineup = filename && await readCache(filename);
      if (!lineup) {
        lineup = await request(info, '/lineups/' + encodeURIComponent(info.ListingsId), { signal });
        if (filename && lineup) await writeCache(filename, lineup);
      }
      const payload = fields(lineup);
      const stations = new Map(responseArray(payload.stations ?? []).map(value => {
        const station = requiredFields(value, 'stationID');
        return [String(station.stationID).toLowerCase(), station] as const;
      }));
      return responseArray(payload.map ?? []).map(value => {
        const channel = requiredFields(value, 'stationID');
        const station = stations.get(String(channel.stationID).toLowerCase());
        const selected = [channel.logicalChannelNumber, channel.channel].find(value => optionalResponseText(value)?.trim());
        const number = selected == null
          ? String(channel.atscMajor ?? 0) + '.' + String(channel.atscMinor ?? 0) : responseText(selected);
        const Number = number.replace(/^0+/u, '');
        const logo = fields(station?.logo);
        const address = optionalResponseText(logo.URL ?? logo.url);
        return { Id: channel.stationID, Name: optionalResponseText(station?.name)?.trim() ? station?.name : Number, Number,
          CallSign: station?.callsign, ImageUrl: removeSchedulesDirectArtworkToken(address), ChannelType: 'TV' };
      });
    },
    async getCountries({ signal }: ListingsRequest = {}) {
      signal?.throwIfAborted();
      if (typeof imagePolicy?.getCountries !== 'function') {
        throw Object.assign(new Error('Schedules Direct country discovery requires its provider client.'), { status: 503 });
      }
      return imagePolicy.getCountries(signal);
    },
    async getPrograms(info: ListingsProviderInfo, channelId: string | null, start: ListingsDate, end: ListingsDate, { signal }: ListingsRequest = {}) {
      if (accountMetadataUntil(info.Username) > now() || await imagePolicy?.isMetadataDailyLimitActive?.()) throw new Error('The Schedules Direct daily request limit has been reached.');
      const station = required(channelId, 'channelId').replace(/\.json\.schedulesdirect\.org/giu, '').replace(/^I+/u, '');
      await authorized(info, signal);
      return getSchedulePrograms(station, start, end, { now, signal, api, listingId: info.Id, retryTimes, imagePolicy,
        applyCode: code => applyCode(code, info.Username),
        cacheName, readCache, writeCache, pruneScheduleCache, post: (route, body) => request(info, route, { method: 'POST', body, signal }) });
    },
  };
}
