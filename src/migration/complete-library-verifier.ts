import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { failureProperty } from '../core/operation-failure.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { validateMediaAccessPlan, verifyNativeMediaAccess } from './media-access.js';

const declaredGuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const observedGuid = /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/iu;
const states = ['Idle', 'Running', 'Cancelling'] as const;
const taskStates: ReadonlySet<unknown> = new Set(states);
const taskStatuses: ReadonlySet<unknown> = new Set(['Completed', 'Failed', 'Cancelled', 'Aborted']);
const jsonLimits = Object.freeze({ tasks: 4 * 1024 * 1024, virtualFolders: 8 * 1024 * 1024 });

type ScanState = (typeof states)[number];
type ScanTask = { Id: string; Key: 'RefreshLibrary'; State: ScanState; LastExecutionResult: unknown };
type VerificationCode = 'invalid-declaration' | 'invalid-response' | 'native-http' | 'scan-task-ambiguous' | 'scan-task-busy'
  | 'scan-not-completed' | 'scan-timeout' | 'library-inventory-mismatch' | 'inventory-changed' | 'duplicate-native-item'
  | 'library-item-mismatch' | 'item-access-failed';
type NativeOriginOptions = { baseUrl?: string | URL; accessToken?: string; signal?: AbortSignal; requestTimeoutMs?: number };
type ScanOptions = NativeOriginOptions & { scanTimeoutMs?: number; pollIntervalMs?: number };
type MediaAccessDatabase = Parameters<typeof validateMediaAccessPlan>[1];
type CompleteLibraryOptions = ScanOptions & {
  database: MediaAccessDatabase;
  baseUrl: string | URL;
  accessToken: string;
  pageSize?: number;
};
type ResponseCapture = { headers: Record<string, string>; bytes: number; sha256: string; bodyBase64: string; bodyText: string };
type NativeRequest = { method: string; route: string; status: number; response?: ResponseCapture };
type NativeRequestOptions = { method?: string; captureResponse?: boolean };
type NativeLibrary = { itemId: string; name: string; collectionType: string | null; locations: string[]; locationKeys: string[] };
type DeclaredLibrary = NativeLibrary & { itemIds: string[] };
type DeclaredItem = Record<string, unknown> & { itemId: string; identityPath: string; identityRoot: string };
type InventoryItem = { itemId: string; identityPath: string; mediaType: 'Audio' | 'Video' };
type InventoryReport = { itemId: string; name: string; itemCount: number; items: InventoryItem[] };

export class CompleteLibraryVerificationError extends Error {
  declare code: VerificationCode;
  declare evidence?: Record<string, unknown>;

  constructor(code: VerificationCode, message: string, evidence?: Record<string, unknown>) {
    super(message);
    this.name = 'CompleteLibraryVerificationError';
    this.code = code;
    if (evidence !== undefined) this.evidence = evidence;
  }
}

function fail(code: VerificationCode, message: string, evidence?: Record<string, unknown>): never {
  throw new CompleteLibraryVerificationError(code, message, evidence);
}
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value: unknown, allowed: readonly string[], description: string): Record<string, unknown> => {
  if (!record(value)
    || Object.keys(value).some(key => !allowed.includes(key)) || allowed.some(key => !Object.hasOwn(value, key))) {
    fail('invalid-declaration', `${description} has unknown or missing fields`);
  }
  return value;
};
const normalizeGuid = (value: unknown) => typeof value === 'string' && observedGuid.test(value) ? value.replaceAll('-', '').toLowerCase() : undefined;
const pathApi = (value: string) => /^[A-Za-z]:[\\/]|^\\\\/u.test(value) ? path.win32 : path.posix;
const identityPath = (value: unknown, description: string, code: VerificationCode = 'invalid-declaration'): string => {
  const api = typeof value === 'string' ? pathApi(value) : path.posix;
  if (typeof value !== 'string' || !value || /[\0\r\n]/u.test(value) || /(^|[\\/])\.\.?([\\/]|$)/u.test(value)
    || !api.isAbsolute(value) || value.includes('://') || /^\/(?:[\\/])/u.test(value)
    || api === path.win32 && !/^[A-Za-z]:[\\/]|^\\\\[^\\/]+[\\/][^\\/]+/u.test(value)) {
    fail(code, `${description} must be an absolute filesystem path without traversal`);
  }
  return value;
};
const identityPathKey = (value: string) => {
  const api = pathApi(value); let normalized = api.normalize(value);
  if (normalized.length > api.parse(normalized).root.length) normalized = normalized.replace(/[\\/]+$/u, '');
  return api === path.win32 ? ordinalIgnoreCaseKey(normalized) : normalized;
};
const comparableSet = (values: readonly string[], key: (value: string) => string = value => value) => [...new Set(values.map(key))].sort();
const sameSet = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((value, index) => value === right[index]);

function originAndToken(baseUrl: NativeOriginOptions['baseUrl'], accessToken: unknown) {
  const base = new URL(baseUrl === undefined ? String(baseUrl) : baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash || base.pathname !== '/') {
    throw new TypeError('An explicit Jellyfin HTTP origin is required');
  }
  if (typeof accessToken !== 'string' || !accessToken || /[\r\n"]/u.test(accessToken)) throw new TypeError('A Jellyfin access token is required');
  return { base, accessToken };
}

function positiveInteger(value: number, description: string, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new TypeError(`${description} must be a positive safe integer`);
  return value;
}

async function boundedJson(response: Response, maximumBytes: number, signal?: AbortSignal, capture?: (bytes: Buffer) => void): Promise<unknown> {
  const declaredLength = response.headers.get('content-length');
  if (declaredLength != null && (!/^(?:0|[1-9][0-9]*)$/u.test(declaredLength) || BigInt(declaredLength) > BigInt(maximumBytes))) {
    await response.body?.cancel().catch(() => {});
    fail('invalid-response', 'Native JSON response exceeds its verification limit');
  }
  const chunks: Buffer[] = []; let length = 0;
  try {
    const body: AsyncIterable<Uint8Array> | readonly Uint8Array[] = response.body ?? [];
    for await (const chunk of body) {
      signal?.throwIfAborted();
      length += chunk.length;
      if (length > maximumBytes) fail('invalid-response', 'Native JSON response exceeds its verification limit');
      chunks.push(Buffer.from(chunk));
    }
  } finally {
    if (response.body && !response.body.locked) await response.body.cancel().catch(() => {});
  }
  const bytes = Buffer.concat(chunks, length);
  capture?.(bytes);
  try { return JSON.parse(bytes.toString('utf8')); }
  catch { fail('invalid-response', 'Native endpoint returned invalid JSON'); }
}

function nativeClient({ baseUrl, accessToken, signal, requestTimeoutMs }: NativeOriginOptions & { requestTimeoutMs: number }) {
  const { base, accessToken: token } = originAndToken(baseUrl, accessToken);
  positiveInteger(requestTimeoutMs, 'Request timeout');
  const requests: NativeRequest[] = [];
  function request(route: string, options?: NativeRequestOptions & { maximumBytes?: undefined }): Promise<Response>;
  function request(route: string, options: NativeRequestOptions & { maximumBytes: number }): Promise<unknown>;
  async function request(route: string, {
    method = 'GET', maximumBytes, captureResponse = false
  }: NativeRequestOptions & { maximumBytes?: number } = {}): Promise<unknown> {
    signal?.throwIfAborted();
    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)])
      : AbortSignal.timeout(requestTimeoutMs);
    const response = await fetch(new URL(route, base), {
      method,
      // Restores can replace the server at this origin between independent
      // observations. Each request must complete its own connection lifetime.
      headers: { Authorization: `MediaBrowser Token="${token}"`, Connection: 'close' },
      redirect: 'error',
      signal: requestSignal,
    });
    const observation: NativeRequest = { method, route, status: response.status };
    requests.push(observation);
    if (maximumBytes == null) return response;
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      fail('native-http', `${method} ${route} returned ${response.status}`);
    }
    const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      await response.body?.cancel().catch(() => {});
      fail('invalid-response', `${method} ${route} did not return JSON`);
    }
    return boundedJson(response, maximumBytes, signal, captureResponse ? bytes => {
      observation.response = { headers: Object.fromEntries(response.headers), bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'), bodyBase64: bytes.toString('base64'),
        bodyText: bytes.toString('utf8') };
    } : undefined);
  }
  return { base, requests, request };
}

function taskReceiptToken(result: unknown): string | null {
  if (result == null) return null;
  if (!record(result)) fail('invalid-response', 'RefreshLibrary has an invalid prior task result');
  return JSON.stringify([result.Id, result.Key, result.StartTimeUtc, result.EndTimeUtc, result.Status]);
}

function isScanState(value: unknown): value is ScanState { return taskStates.has(value); }
function validateTask(task: unknown, expectedId?: string): ScanTask {
  if (!record(task) || typeof task.Id !== 'string' || !task.Id
    || task.Key !== 'RefreshLibrary' || !isScanState(task.State) || expectedId != null && task.Id !== expectedId) {
    fail('invalid-response', 'RefreshLibrary task identity or state is invalid');
  }
  return { Id: task.Id, Key: task.Key, State: task.State, LastExecutionResult: task.LastExecutionResult };
}

function completedReceipt(task: ScanTask, previousToken: string | null, acceptedAt: number) {
  const result = task.LastExecutionResult;
  const token = taskReceiptToken(result);
  if (token === previousToken) return undefined;
  if (!record(result) || result.Id !== task.Id || result.Key !== 'RefreshLibrary' || !taskStatuses.has(result.Status)) {
    fail('invalid-response', 'RefreshLibrary returned an unknown completion receipt');
  }
  const started = Date.parse(String(result.StartTimeUtc)), ended = Date.parse(String(result.EndTimeUtc));
  if (!Number.isFinite(started) || !Number.isFinite(ended) || ended < started) fail('invalid-response', 'RefreshLibrary returned invalid completion times');
  // HTTP Date has one-second precision. Bind the receipt to this POST using the
  // server's clock, allowing only that truncation interval.
  if (started < acceptedAt - 1000 || ended < acceptedAt - 1000) {
    fail('scan-not-completed', 'RefreshLibrary returned a completion receipt older than this verification request');
  }
  if (result.Status !== 'Completed') fail('scan-not-completed', `RefreshLibrary finished with ${result.Status}`, { taskId: task.Id, result });
  return {
    completed: true,
    taskId: task.Id,
    key: result.Key,
    status: result.Status,
    startTimeUtc: new Date(started).toISOString(),
    endTimeUtc: new Date(ended).toISOString(),
  };
}

/** Run the actual native RefreshLibrary scheduled task and require a new successful completion receipt. */
export async function runNativeCompleteLibraryScan({
  baseUrl,
  accessToken,
  signal,
  requestTimeoutMs = 30000,
  scanTimeoutMs = 30 * 60 * 1000,
  pollIntervalMs = 250,
}: ScanOptions = {}) {
  positiveInteger(scanTimeoutMs, 'Scan timeout');
  positiveInteger(pollIntervalMs, 'Scan polling interval', scanTimeoutMs);
  const client = nativeClient({ baseUrl, accessToken, signal, requestTimeoutMs });
  const tasks = await client.request('/ScheduledTasks', { maximumBytes: jsonLimits.tasks });
  if (!Array.isArray(tasks)) fail('invalid-response', 'ScheduledTasks response is not an array');
  const matching: unknown[] = tasks.filter((task: unknown) => failureProperty(task, 'Key') === 'RefreshLibrary');
  if (matching.length !== 1) fail('scan-task-ambiguous', `Expected exactly one RefreshLibrary task, found ${matching.length}`);
  const initial = validateTask(matching[0]);
  if (initial.State !== 'Idle') fail('scan-task-busy', `RefreshLibrary was ${initial.State} before verification`);
  const previousToken = taskReceiptToken(initial.LastExecutionResult);
  const start = await client.request(`/ScheduledTasks/Running/${encodeURIComponent(initial.Id)}`, { method: 'POST' });
  if (start.status !== 204) {
    await start.body?.cancel().catch(() => {});
    fail('native-http', `Starting RefreshLibrary returned ${start.status}`);
  }
  const acceptedAt = Date.parse(start.headers.get('date') ?? '');
  if (!Number.isFinite(acceptedAt)) {
    await start.body?.cancel().catch(() => {});
    fail('invalid-response', 'Starting RefreshLibrary did not return a valid server Date');
  }
  await start.body?.cancel().catch(() => {});
  const deadline = Date.now() + scanTimeoutMs;
  let observedRunning = false;
  for (;;) {
    signal?.throwIfAborted();
    const current = validateTask(await client.request(`/ScheduledTasks/${encodeURIComponent(initial.Id)}`, { maximumBytes: jsonLimits.tasks }), initial.Id);
    if (current.State === 'Cancelling') fail('scan-not-completed', 'RefreshLibrary entered Cancelling state');
    observedRunning ||= current.State === 'Running';
    if (current.State === 'Idle') {
      const receipt = completedReceipt(current, previousToken, acceptedAt);
      if (receipt) {
        return { ...receipt, observedRunning, requests: client.requests };
      }
    }
    if (Date.now() >= deadline) fail('scan-timeout', 'RefreshLibrary did not produce a new completion receipt before the timeout');
    await delay(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())), undefined, { signal });
  }
}

/** Validate the immutable declaration against the database without contacting Jellyfin. */
export async function validateCompleteLibraryDeclaration(input: unknown, database: MediaAccessDatabase) {
  const declaration = exactKeys(structuredClone(input), ['scope', 'libraries', 'items'], 'complete library declaration');
  if (declaration.scope !== 'complete-library'
    || !Array.isArray(declaration.libraries) || declaration.libraries.length === 0
    || !Array.isArray(declaration.items) || declaration.items.length === 0) {
    fail('invalid-declaration', 'Complete-library scope requires non-empty libraries and items');
  }
  const items: readonly unknown[] = declaration.items;
  const accessPlan = { scope: 'explicit-items', items };
  let accessDeclaration: Awaited<ReturnType<typeof validateMediaAccessPlan>>;
  try { accessDeclaration = await validateMediaAccessPlan(accessPlan, database); }
  catch (error) {
    if (error instanceof CompleteLibraryVerificationError) throw error;
    fail('invalid-declaration', `media access declaration is invalid: ${failureProperty(error, 'message')}`);
  }
  const declaredItems = new Map<string, DeclaredItem>();
  for (const candidate of items) {
    if (!hasDeclaredItemIdentity(candidate)) fail('invalid-declaration', 'declared media item identity is invalid');
    declaredItems.set(candidate.itemId.replaceAll('-', '').toLowerCase(), candidate);
  }
  const assigned = new Set<string>(), libraryIds = new Set<string>();
  const libraries: DeclaredLibrary[] = declaration.libraries.map((input: unknown) => {
    const library = exactKeys(input, ['itemId', 'name', 'collectionType', 'locations', 'itemIds'], 'library declaration');
    const itemId = normalizeGuid(library.itemId);
    if (!itemId || typeof library.itemId !== 'string' || !declaredGuid.test(library.itemId) || libraryIds.has(itemId)) fail('invalid-declaration', 'library item IDs must be unique canonical GUIDs');
    libraryIds.add(itemId);
    if (typeof library.name !== 'string' || !library.name || /[\0\r\n]/u.test(library.name)
      || library.collectionType !== null && (typeof library.collectionType !== 'string' || !library.collectionType || /[\0\r\n]/u.test(library.collectionType))
      || !Array.isArray(library.locations) || library.locations.length === 0 || !Array.isArray(library.itemIds)) {
      fail('invalid-declaration', 'library name, collection type, locations or item IDs are invalid');
    }
    const locations = library.locations.map((location: unknown, index) => identityPath(location, `library location ${index}`));
    const locationKeys = comparableSet(locations, identityPathKey);
    if (locationKeys.length !== locations.length) fail('invalid-declaration', 'library locations must be unique');
    const itemIds = library.itemIds.map((value: unknown) => {
      const normalized = normalizeGuid(value);
      if (!normalized || typeof value !== 'string' || !declaredGuid.test(value)) fail('invalid-declaration', 'library item IDs must reference declared media items');
      const item = declaredItems.get(normalized);
      if (!item) fail('invalid-declaration', 'library item IDs must reference declared media items');
      assigned.add(normalized);
      if (!locationKeys.includes(identityPathKey(item.identityRoot))) fail('invalid-declaration', 'declared media identity root is not a location of its assigned library');
      return normalized;
    });
    if (new Set(itemIds).size !== itemIds.length) fail('invalid-declaration', 'library item IDs must be unique within each library');
    return { itemId, name: library.name, collectionType: library.collectionType, locations, locationKeys, itemIds };
  });
  if (assigned.size !== declaredItems.size) fail('invalid-declaration', 'every declared media item must be assigned to at least one library');
  return {
    declarationValid: true,
    scope: declaration.scope,
    libraryCount: libraries.length,
    itemCount: declaredItems.size,
    libraries,
    declaredItems,
    accessPlan,
    accessDeclaration,
  };
}

function hasDeclaredItemIdentity(item: unknown): item is DeclaredItem {
  return record(item) && typeof item.itemId === 'string' && typeof item.identityPath === 'string' && typeof item.identityRoot === 'string';
}

function observedVirtualFolder(folder: unknown, index: number): NativeLibrary {
  const { ItemId, Name, CollectionType, Locations } = record(folder) ? folder : {};
  const itemId = normalizeGuid(ItemId);
  const name = typeof Name === 'string' && Name && !/[\0\r\n]/u.test(Name) ? Name : undefined;
  const collectionType = CollectionType === null || typeof CollectionType === 'string' ? CollectionType : undefined;
  const locationValues: readonly unknown[] | undefined = Array.isArray(Locations) && Locations.length ? Locations : undefined;
  if (!itemId || name === undefined || collectionType === undefined || !locationValues) {
    const invalidFields = [
      ...(!itemId ? ['ItemId'] : []),
      ...(name === undefined ? ['Name'] : []),
      ...(collectionType === undefined ? ['CollectionType'] : []),
      ...(!locationValues ? ['Locations'] : []),
    ];
    fail('invalid-response', 'Native virtual folder response contains an unknown entry', { index, invalidFields, folder });
  }
  const locations = locationValues.map((location, index) => identityPath(location, `native virtual folder location ${index}`, 'invalid-response'));
  const locationKeys = comparableSet(locations, identityPathKey);
  if (locationKeys.length !== locations.length) fail('invalid-response', 'Native virtual folder contains duplicate locations');
  return { itemId, name, collectionType, locations, locationKeys };
}

async function verifyNativeInventory(validated: Awaited<ReturnType<typeof validateCompleteLibraryDeclaration>>,
  client: ReturnType<typeof nativeClient>, { pageSize, signal }: { pageSize: number; signal?: AbortSignal }) {
  const virtualFolders = await client.request('/Library/VirtualFolders', { maximumBytes: jsonLimits.virtualFolders, captureResponse: true });
  if (!Array.isArray(virtualFolders)) fail('invalid-response', 'Library/VirtualFolders response is not an array');
  const observedFolders = virtualFolders.map(observedVirtualFolder);
  if (new Set(observedFolders.map(folder => folder.itemId)).size !== observedFolders.length) fail('invalid-response', 'Native virtual folders contain duplicate item IDs');
  const declaredLibraryIds = comparableSet(validated.libraries.map(library => library.itemId));
  const observedLibraryIds = comparableSet(observedFolders.map(folder => folder.itemId));
  if (!sameSet(declaredLibraryIds, observedLibraryIds)) {
    fail('library-inventory-mismatch', 'Declared and native virtual library IDs differ', { declaredLibraryIds, observedLibraryIds });
  }
  for (const library of validated.libraries) {
    const observed = observedFolders.find(folder => folder.itemId === library.itemId);
    if (!observed || observed.name !== library.name || observed.collectionType !== library.collectionType || !sameSet(library.locationKeys, observed.locationKeys)) {
      fail('library-inventory-mismatch', `Native virtual library differs from declaration: ${library.itemId}`, { declared: library, observed });
    }
  }
  const reports: InventoryReport[] = [];
  for (const library of validated.libraries) {
    const expectedIds = comparableSet(library.itemIds);
    const expectedIdSet = new Set(library.itemIds);
    const seenIds = new Set<string>(), seenPaths = new Set<string>(), observedItems: InventoryItem[] = [];
    let startIndex = 0, total: number | undefined;
    do {
      signal?.throwIfAborted();
      const query = new URLSearchParams({
        ParentId: library.itemId,
        Recursive: 'true',
        Filters: 'IsNotFolder',
        CollapseBoxSetItems: 'false',
        Fields: 'Path',
        EnableImages: 'false',
        EnableUserData: 'false',
        EnableTotalRecordCount: 'true',
        SortBy: 'SortName',
        SortOrder: 'Ascending',
        StartIndex: String(startIndex),
        Limit: String(pageSize),
      });
      const maximumBytes = Math.min(64 * 1024 * 1024, 1024 * 1024 + pageSize * 256 * 1024);
      const page = await client.request(`/Items?${query}`, { maximumBytes });
      if (!record(page) || !Array.isArray(page.Items)
        || typeof page.TotalRecordCount !== 'number' || !Number.isSafeInteger(page.TotalRecordCount) || page.TotalRecordCount < 0
        || !Number.isSafeInteger(page.StartIndex) || page.StartIndex !== startIndex || page.Items.length > pageSize) {
        fail('invalid-response', 'Native item enumeration returned an invalid page');
      }
      if (total == null) total = page.TotalRecordCount;
      else if (total !== page.TotalRecordCount) fail('inventory-changed', 'Native item count changed during enumeration');
      if (page.Items.length === 0 && startIndex < total) fail('invalid-response', 'Native item enumeration ended before its declared total');
      const items: readonly unknown[] = page.Items;
      for (const item of items) {
        const itemId = record(item) ? normalizeGuid(item.Id) : undefined;
        if (!itemId || !record(item) || typeof item.Path !== 'string' || item.IsFolder !== false || (item.MediaType !== 'Audio' && item.MediaType !== 'Video')
          || item.LocationType !== 'FileSystem') fail('invalid-response', 'Native item enumeration contains an unknown or non-filesystem item');
        if (seenIds.has(itemId)) fail('duplicate-native-item', `Native item enumeration repeated ${itemId}`);
        const itemPathKey = identityPathKey(identityPath(item.Path, 'native item path', 'invalid-response'));
        if (seenPaths.has(itemPathKey)) fail('duplicate-native-item', `Native item enumeration repeated path ${item.Path}`);
        seenIds.add(itemId); seenPaths.add(itemPathKey);
        const declaration = validated.declaredItems.get(itemId);
        if (!declaration || !expectedIdSet.has(itemId) || declaration.identityPath !== item.Path) {
          fail('library-item-mismatch', `Native item is extra or differs from its declaration: ${itemId}`, { libraryId: library.itemId, item });
        }
        observedItems.push({ itemId, identityPath: item.Path, mediaType: item.MediaType });
      }
      startIndex += page.Items.length;
    } while (startIndex < total);
    const observedIds = comparableSet(observedItems.map(item => item.itemId));
    if (startIndex !== total || !sameSet(expectedIds, observedIds)) {
      fail('library-item-mismatch', `Declared and native items differ for library ${library.itemId}`, {
        libraryId: library.itemId,
        declaredItemIds: expectedIds,
        observedItemIds: observedIds,
        nativeTotal: total,
      });
    }
    reports.push({ itemId: library.itemId, name: library.name, itemCount: observedItems.length, items: observedItems });
  }
  return { exact: true, virtualLibraryCount: observedFolders.length, itemCount: validated.declaredItems.size, libraries: reports, requests: client.requests };
}

/**
 * Verify three independent facts: a successful native full scan, an exact declared/native inventory,
 * and per-item playback/byte access. This intentionally does not promote release acceptance.
 */
export async function verifyNativeCompleteLibrary(declaration: unknown, {
  database,
  baseUrl,
  accessToken,
  signal,
  requestTimeoutMs = 30000,
  scanTimeoutMs = 30 * 60 * 1000,
  pollIntervalMs = 250,
  pageSize = 100,
}: CompleteLibraryOptions) {
  positiveInteger(pageSize, 'Inventory page size', 1000);
  const validated = await validateCompleteLibraryDeclaration(declaration, database);
  const scan = await runNativeCompleteLibraryScan({ baseUrl, accessToken, signal, requestTimeoutMs, scanTimeoutMs, pollIntervalMs });
  const client = nativeClient({ baseUrl, accessToken, signal, requestTimeoutMs });
  let inventory: Awaited<ReturnType<typeof verifyNativeInventory>>;
  try { inventory = await verifyNativeInventory(validated, client, { pageSize, signal }); }
  catch (error) {
    if (error instanceof CompleteLibraryVerificationError) {
      error.evidence = { ...error.evidence, scan, requests: client.requests };
    }
    throw error;
  }
  const access = await verifyNativeMediaAccess(validated.accessPlan, { database, baseUrl, accessToken, signal, timeoutMs: requestTimeoutMs });
  if (!access.declaredItemsVerified || access.items.length !== validated.itemCount || access.items.some(item => !item.verified)) {
    fail('item-access-failed', 'At least one declared native media item was not enumerable, playable, or byte-exact', { scan, inventory, access });
  }
  return {
    checkedAt: new Date().toISOString(),
    origin: client.base.origin,
    declaration: {
      scope: validated.scope,
      libraryCount: validated.libraryCount,
      itemCount: validated.itemCount,
    },
    scan,
    inventory,
    access,
    checks: { scanCompleted: true, libraryInventoryExact: true, declaredItemsPlayable: true },
    acceptancePromotionRequired: true,
  };
}
