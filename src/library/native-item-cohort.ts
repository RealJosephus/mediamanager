import { randomUUID } from 'node:crypto';
import { serialize, deserialize } from 'node:v8';
import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextBytes } from '../database/native-text.js';
import { failureProperty } from '../core/operation-failure.js';
import { dateTicks } from './records.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { nativeFileSystemPathKey } from './root-folder-file-data.js';
import { captureNativeItemState, restoreNativeItemState, restoreEvictedNativeItemLinks, observeNativeItemState,
  acquireNativeItemLinkOwner, isNativeItemEntity } from './native-item-entity.js';
import { EMPTY_NATIVE_LINKS, isLinkedChildrenHandle as linkedChildrenBrand } from './postgres-linked-children.js';
import type { CapturedNativeItemState, NativeItemEntity, NativeItemLease, NativeItemLinkHandle,
  NativeItemLinkStore, NativeLinkSession } from './native-item-entity-contracts.js';

type Work<Result> = Result | PromiseLike<Result>;
type SlotSource = <Result>(work: (item: NativeItemEntity) => Work<Result>) => Work<Result>;
export type SlotPageOptions = { after?: bigint; limit?: number };
type SlotSelection = { readonly text: string; readonly values: readonly unknown[] };
type SlotOrdinal = bigint | string | number;
type SlotRow = { slot_id: string; state: Buffer };
type StoredCohortState = CapturedNativeItemState & { values: { Id: string } };
type CohortScope = NativeItemLease & {
  run<Result>(operation: (session: NativeLinkSession) => Work<Result>): Promise<Result>;
};
export interface CohortLinkStore extends NativeItemLinkStore {
  schemaName: string;
  admitScope(): CohortScope;
  releaseStateScope(scopeId: string, options: { session: NativeLinkSession }): Work<void>;
  flushReleases(options?: { session?: NativeLinkSession | null }): Work<void>;
}
interface CohortHooks {
  resolveLiveItem?(id: string, slot: string): NativeItemEntity | null | undefined;
  resolveSourceSlot?(slot: string): Work<SlotSource | null | undefined>;
  onRelease?(options: { session: NativeLinkSession }): unknown;
  onMaterialize?(item: NativeItemEntity, slot: string): unknown;
}
interface CohortOptions extends CohortHooks { linkedChildren: CohortLinkStore }
interface CohortEntry extends CohortHooks {
  id: string;
  links: CohortLinkStore;
  scope: CohortScope;
  slots: WeakMap<NativeItemEntity, string>;
  stateCache: Map<string, Buffer>;
  observers: Set<WeakRef<NativeItemLease>>;
  tail: Promise<unknown>;
  references: number;
  error: unknown;
  errorPresent: boolean;
  revision: number;
  statementPrefix: string;
  states: string;
  rows: string;
}
type CohortItem = { Ordinal: bigint; item: NativeItemEntity };
type EncodedText = Buffer | null;
type EncodedState = [scope: string, slot: string, state: Buffer, id: EncodedText, officialRating: EncodedText,
  customRating: EncodedText, name: EncodedText, endTicks: bigint | null, hasRemoteImage: boolean | null,
  path: EncodedText, nativeType: EncodedText, locations: EncodedText[] | null, country: EncodedText,
  tags: EncodedText[] | null, fileSystemPathKey: EncodedText];

const isLinkedChildrenHandle = (value: unknown): value is NativeItemLinkHandle => linkedChildrenBrand(value);
const encode = (value: unknown) => value == null ? null : nativeTextBytes(value);
const aggregateType = 'MediaBrowser.Controller.Entities.AggregateFolder';
const stateCacheLimit = 128;
function cacheState(entry: CohortEntry, slot: string, bytes: Buffer) {
  entry.stateCache.delete(slot);
  entry.stateCache.set(slot, bytes);
  if (entry.stateCache.size > stateCacheLimit) {
    const oldest = entry.stateCache.keys().next().value;
    if (oldest !== undefined) entry.stateCache.delete(oldest);
  }
}
async function readState(entry: CohortEntry, session: NativeLinkSession, slot: string) {
  const cached = entry.stateCache.get(slot);
  if (cached !== undefined) { cacheState(entry, slot, cached); return cached; }
  const bytes = (await session.client.query<Pick<SlotRow, 'state'>>({ name: entry.statementPrefix + '_read',
    text: `SELECT state FROM ${entry.states} WHERE scope_id=$1 AND slot_id=$2`, values: [entry.id, slot] })).rows[0]?.state;
  if (bytes !== undefined) cacheState(entry, slot, bytes);
  return bytes;
}
function serializableState(state: CapturedNativeItemState) {
  if (state.values.NativeType !== aggregateType) return state;
  // VirtualChildren is a host-owned entity graph. Its Folder members can own
  // SQL handles, so it cannot be copied into a scalar slot snapshot. Consumers
  // of that graph borrow the admitted Aggregate source through resolveSourceSlot.
  const values = { ...state.values };
  delete values.VirtualChildren;
  return { ...state, values };
}
function plain(value: unknown, seen = new Map<object, object>()): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof Date) return new Date(value);
  if (value instanceof Map) {
    const result = new Map<unknown, unknown>();
    seen.set(value, result);
    const source: ReadonlyMap<unknown, unknown> = value;
    for (const [key, member] of source) result.set(plain(key, seen), plain(member, seen));
    return result;
  }
  if (value instanceof Set) {
    const result = new Set<unknown>();
    seen.set(value, result);
    const source: ReadonlySet<unknown> = value;
    for (const member of source) result.add(plain(member, seen));
    return result;
  }
  const result: object = Array.isArray(value) ? [] : {};
  seen.set(value, result);
  const fields: [string, unknown][] = Object.entries(value);
  for (const [key, member] of fields) Object.defineProperty(result, key, {
    value: plain(member, seen), enumerable: true, writable: true, configurable: true
  });
  return result;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isCapturedDate(value: unknown): value is CapturedNativeItemState['date'] {
  if (value === undefined) return true;
  if (!isRecord(value) || !Object.hasOwn(value, 'value')) return false;
  const json = value.json;
  return json === null || isRecord(json) && typeof json.value === 'string'
    && (json.kind === 'Utc' || json.kind === 'Local' || json.kind === 'Unspecified')
    && (json.offsetMinutes === null || typeof json.offsetMinutes === 'number');
}
function isCapturedFolder(value: unknown): value is CapturedNativeItemState['folder'] {
  if (value === null) return true;
  if (!isRecord(value) || typeof value.loaded !== 'boolean'
    || value.kind !== 'null' && value.kind !== 'empty' && value.kind !== 'relation') return false;
  const token = value.token;
  return token === null || isRecord(token)
    && ['runtimeId', 'scopeId', 'slotId', 'setId', 'revision'].every(field => typeof token[field] === 'string');
}
function isCapturedState(value: unknown): value is StoredCohortState {
  if (!isRecord(value)) return false;
  const { values, hiddenValues, repositoryColumns, folder, date, sorting } = value;
  return isRecord(values) && typeof values.Id === 'string' && isRecord(hiddenValues)
    && (repositoryColumns === undefined || isRecord(repositoryColumns))
    && isCapturedFolder(folder) && isCapturedDate(date) && isRecord(sorting)
    && ['name', 'forcedSortName', 'sortName'].every(field => Object.hasOwn(sorting, field));
}
function deserializeState(bytes: Buffer): StoredCohortState {
  const state: unknown = deserialize(bytes);
  if (!isCapturedState(state)) throw new TypeError('Invalid native item cohort state.');
  return state;
}
function active(view: NativeItemCohort) {
  if (view.released) throw new Error('The typed item cohort has been released.');
}
function failureMessage(error: unknown, fallback: string) {
  const message = failureProperty(error, 'message');
  return message == null ? fallback : String(message);
}
function materialized(entry: CohortEntry, item: NativeItemEntity, slot: string) {
  const result = entry.onMaterialize?.(item, slot);
  if (result && typeof failureProperty(result, 'then') === 'function') throw new TypeError('A typed materialization hook must complete synchronously.');
}
function enqueue<Result>(entry: CohortEntry, operation: (session: NativeLinkSession) => Work<Result>) {
  const pending = entry.tail.then(() => entry.scope.run(operation));
  entry.tail = pending.catch((error: unknown) => {
    if (!entry.errorPresent) { entry.error = error; entry.errorPresent = true; }
  });
  return pending;
}
async function flush(entry: CohortEntry) {
  await entry.tail;
  if (entry.errorPresent) throw entry.error;
}
function encodeList(value: unknown): EncodedText[] | null {
  if (value == null) return null;
  if (!Array.isArray(value)) throw new TypeError('Expected a captured native text list.');
  return value.map(encode);
}
function stateValues(entry: CohortEntry, slot: string, state: CapturedNativeItemState): EncodedState {
  // Null means the native remote-image predicate would throw when it is evaluated.
  // Capture itself must not run a later Guide consumer's failure early.
  let hasRemoteImage: boolean | null = false;
  if (!Array.isArray(state.values.ImageInfos)) hasRemoteImage = null;
  else {
    const images: readonly unknown[] = state.values.ImageInfos;
    for (const image of images) {
      const path = failureProperty(image, 'Path');
      if (typeof path !== 'string') { hasRemoteImage = null; break; }
      if (ordinalIgnoreCaseKey(path).startsWith('HTTP')) { hasRemoteImage = true; break; }
    }
  }
  const nativeType = state.values.NativeType, path = state.values.Path;
  if (typeof nativeType !== 'string') throw new TypeError('Expected a captured native item type.');
  if (path != null && typeof path !== 'string') throw new TypeError('Expected a captured native path.');
  const type = nativeType.split('.').at(-1);
  const locations = type === 'AggregateFolder' || type === 'CollectionFolder' ? state.values.PhysicalLocationsList
    : path ? [path] : [];
  return [entry.id,slot,serialize(plain(serializableState(state))),encode(state.values.Id),encode(state.values.OfficialRating),encode(state.values.CustomRating),encode(state.sorting.name),
    state.values.EndDate == null ? null : dateTicks(state.values.EndDate), hasRemoteImage,encode(path),encode(nativeType),
    encodeList(locations), encode(state.values.PreferredMetadataCountryCode), encodeList(state.values.Tags), encode(nativeFileSystemPathKey(path))];
}
async function writeStates(entry: CohortEntry, session: NativeLinkSession, rows: readonly EncodedState[]) {
  if (!rows.length) return;
  const values = rows.flat(), placeholders = rows.map((row,index) => '(' + row.map((_value,field) => '$' + (index * row.length + field + 1)).join(',') + ')');
  try { await session.client.query({ name: entry.statementPrefix + '_write_' + rows.length,
    text: `INSERT INTO ${entry.states}(scope_id,slot_id,state,"Id","OfficialRating","CustomRating","Name","EndDateTicks","HasRemoteImage","Path","NativeType","PhysicalLocations","PreferredCountry","Tags","FileSystemPathKey")
    VALUES ${placeholders.join(',')} ON CONFLICT(scope_id,slot_id) DO UPDATE SET state=EXCLUDED.state,"Id"=EXCLUDED."Id",
    "OfficialRating"=EXCLUDED."OfficialRating","CustomRating"=EXCLUDED."CustomRating","Name"=EXCLUDED."Name",
    "EndDateTicks"=EXCLUDED."EndDateTicks","HasRemoteImage"=EXCLUDED."HasRemoteImage","Path"=EXCLUDED."Path","NativeType"=EXCLUDED."NativeType",
    "PhysicalLocations"=EXCLUDED."PhysicalLocations","PreferredCountry"=EXCLUDED."PreferredCountry","Tags"=EXCLUDED."Tags","FileSystemPathKey"=EXCLUDED."FileSystemPathKey"`,
    values }); }
  catch (error) {
    // A rejected dispatch may already have reached PostgreSQL. The next
    // queued mutation must read its actual row instead of an older receipt.
    for (const row of rows) entry.stateCache.delete(row[1]);
    throw error;
  }
  for (const row of rows) cacheState(entry, row[1], row[2]);
}
const cohortSubscriptions = new FinalizationRegistry<{ owner: WeakRef<CohortEntry>; token: WeakRef<NativeItemLease> }>(
  ({ owner, token }) => owner.deref()?.observers.delete(token));

function observe(entry: CohortEntry, item: NativeItemEntity, slot: string) {
  const reference=new WeakRef(entry);
  const subscription = observeNativeItemState(item,(_item,field,value,deleted)=>{
    const current=reference.deref();
    if(!current||current.references===0){subscription.release();return;}
    current.revision++;
    // The source owner observes this live graph; serializing its SQL resource
    // branches would re-enter the database driver through a nested Folder.
    if (_item.NativeType === aggregateType && field === 'VirtualChildren') return;
    const link=field==='LinkedChildren'&&isLinkedChildrenHandle(value)?value.retain():null;
    const captured=field==='LinkedChildren'?value===null?null:value===EMPTY_NATIVE_LINKS?EMPTY_NATIVE_LINKS:link:plain(value);
    enqueue(current,async session=>{
      try {
        // This bounded cache contains only this serial queue's acknowledged
        // SQL bytes. Complete slot storage and every candidate plan stay in
        // PostgreSQL; eviction always falls back to its actual row.
        const previous=await readState(current,session,slot);
        if(previous===undefined)return;
        const state=deserializeState(previous);
        if(field==='LinkedChildren')state.folder={loaded:true,kind:captured===null?'null':captured===EMPTY_NATIVE_LINKS?'empty':'relation',
          token:link?await current.links.pinState(link,{session,scopeId:current.id,slotId:slot}):null};
        else if(['Name','ForcedSortName','SortName'].includes(field)) {
          const name=field==='Name'?'name':field==='ForcedSortName'?'forcedSortName':'sortName';state.sorting[name]=captured;
          if(field!=='SortName')state.sorting.sortName=null;
        } else if (field === 'NativeRepositoryColumns') {
          if (captured !== undefined && !isRecord(captured)) throw new TypeError('Expected a captured native repository row.');
          state.repositoryColumns = captured;
        }
        else if(deleted){delete state.values[field];delete state.hiddenValues[field];}
        else if(Object.hasOwn(state.hiddenValues,field))state.hiddenValues[field]=captured;
        else Object.defineProperty(state.values,field,{value:captured,enumerable:true,writable:true,configurable:true});
        if(field==='DateLastSaved')state.date={value:captured,json:null};
        const row=stateValues(current,slot,state);
        if(!row[2].equals(previous))await writeStates(current,session,[row]);
      } finally { if(link)await current.links.release(link,{session}); }
    }).catch(()=>{});
  });
  // Keep the release handle alive while this listener is installed on a live
  // entity. Cohorts must not keep rehydrated entities or their handles alive.
  const token = new WeakRef(subscription);
  entry.observers.add(token);
  cohortSubscriptions.register(subscription, { owner: reference, token }, token);
}
class NativeItemCohort {
  entry: CohortEntry;
  id: string;
  released: boolean;

  constructor(entry: CohortEntry, id = entry.id) { this.entry = entry; this.id = id; this.released = false; entry.references++; }
  retain(){active(this);return new NativeItemCohort(this.entry,this.id);}
  async flush(){active(this);await flush(this.entry);}
  /** One SQL row per exact captured entity slot, regardless of request repeats. */
  plan(){active(this);return Object.freeze({text:`SELECT slot_id AS "SlotKey","OfficialRating","CustomRating","Name" FROM ${this.entry.states} WHERE scope_id=$1`,values:Object.freeze([this.entry.id])});}
  /** Ordered occurrences and their current identity remain a SQL relation.
   * Consumers can select final per-ID winners without hydrating every item. */
  orderedPlan(){active(this);return Object.freeze({text:`SELECT cohort."Ordinal",cohort.slot_id AS "SlotKey",state."Id"
    FROM ${this.entry.rows} cohort JOIN ${this.entry.states} state ON state.scope_id=cohort.scope_id AND state.slot_id=cohort.slot_id
    WHERE cohort.view_id=$1`,values:Object.freeze([this.id])});}
  async slotPage({ after = 0n, limit = 128 }: SlotPageOptions = {}) {
    active(this);
    if (typeof after !== 'bigint' || after < 0n || !Number.isInteger(limit) || limit < 1 || limit > 128) {
      throw new TypeError('Typed pages require a bigint cursor and a limit from 1 to 128.');
    }
    await this.flush();
    // The request snapshot may predate the independently published cohort.
    const plan = this.orderedPlan(), offset = plan.values.length;
    return this.entry.scope.run(async session => (await session.client.query<{ Ordinal: SlotOrdinal; SlotKey: string }>({
      text: `SELECT source."Ordinal",source."SlotKey" FROM (${plan.text}) source
        WHERE source."Ordinal">$${offset + 1} ORDER BY source."Ordinal" LIMIT $${offset + 2}`,
      values: [...plan.values, after, limit],
    })).rows);
  }
  /** Directory consumers select the first exact cached occurrence in SQL. */
  pathPlan(){active(this);return Object.freeze({text:`SELECT cohort."Ordinal",cohort.slot_id AS "SlotKey",state."Id",state."Path",state."NativeType",state."PhysicalLocations",state."PreferredCountry",state."Tags",state."FileSystemPathKey"
    FROM ${this.entry.rows} cohort JOIN ${this.entry.states} state ON state.scope_id=cohort.scope_id AND state.slot_id=cohort.slot_id
    WHERE cohort.view_id=$1`,values:Object.freeze([this.id])});}
  /** Guide filtering inspects these live scalar projections in SQL. Invalid
   * image paths stay candidates so the native predicate fails at consumption. */
  guideImagePlan(){active(this);return Object.freeze({text:`SELECT cohort."Ordinal",cohort.slot_id AS "SlotKey",state."Id",state."EndDateTicks",state."HasRemoteImage"
    FROM ${this.entry.rows} cohort JOIN ${this.entry.states} state ON state.scope_id=cohort.scope_id AND state.slot_id=cohort.slot_id
    WHERE cohort.view_id=$1`,values:Object.freeze([this.id])});}
  async captureSlot(item: unknown) {
    return (await this.captureSlots([item]))[0];
  }
  async captureSlots(items: readonly unknown[]) {
    active(this);
    if (!Array.isArray(items) || items.length > 128) throw new TypeError('Typed capture pages require at most 128 items.');
    const retained = this.retain(), entry = this.entry;
    const owners: NativeItemLease[] = [], captured: { item: NativeItemEntity; slot: string }[] = [], slots: string[] = [];
    const candidates: readonly unknown[] = items;
    let invalid: TypeError | undefined, failure: unknown, failed = false;
    try {
      await enqueue(entry, async session => {
        const rows = new Map<string, EncodedState>();
        let primary: unknown, primaryFailed = false;
        try {
          for (const item of candidates) {
            if (!isNativeItemEntity(item)) { invalid = new TypeError('An exact native item is required.'); break; }
            const existing = entry.slots.get(item);
            const slot = existing || randomUUID();
            if (!existing) entry.slots.set(item, slot);
            owners.push(acquireNativeItemLinkOwner(item));
            const state = await captureNativeItemState(item,{linkedChildren:entry.links,session,scopeId:entry.id,slotId:slot});
            // Freeze each snapshot before the next item's asynchronous pin.
            rows.set(slot,stateValues(entry,slot,state)); slots.push(slot); captured.push({item,slot});
            if (!existing) observe(entry,item,slot);
          }
        } catch (error) { primary = error; primaryFailed=true; }
        try { await writeStates(entry,session,[...rows.values()]); }
        catch (error) { throw primaryFailed
          ? new AggregateError([primary, error], failureMessage(primary, 'Typed state capture failed.'), { cause: primary }) : error; }
        if (primaryFailed) throw primary;
      });
      for (const {item,slot} of captured) materialized(entry,item,slot);
      if (invalid) throw invalid;
      return slots;
    } catch (error) { failure = error; failed=true; throw error; }
    finally {
      const errors: unknown[] = [];
      for (const cleanup of [...owners.map(owner => () => owner.release()), () => entry.links.flushReleases(), () => retained.release()]) {
        try { await cleanup(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(failed ? [failure,...errors] : errors,
        failureMessage(failure, 'Typed capture ownership cleanup failed.'), failed ? { cause: failure } : undefined);
    }
  }
  async appendSlot(slot: string, { ordinal }: { ordinal?: bigint } = {}) {
    active(this);if(typeof slot!=='string'||typeof ordinal!=='bigint'||ordinal<=0n)throw new TypeError('An owned slot and positive bigint ordinal are required.');
    await this.appendSlots([slot], { ordinals: [ordinal] });
    return slot;
  }
  async appendSlots(slots: readonly string[], { ordinals }: { ordinals?: readonly bigint[] } = {}) {
    active(this);
    if (!Array.isArray(slots) || slots.length > 128 || !Array.isArray(ordinals) || ordinals.length !== slots.length
      || slots.some((slot: unknown) => typeof slot !== 'string')
      || ordinals.some((ordinal: unknown) => typeof ordinal !== 'bigint' || ordinal <= 0n)) {
      throw new TypeError('Owned slot pages require at most 128 slots and positive bigint ordinals.');
    }
    if (!slots.length) return slots;
    const entry = this.entry;
    const orderedSlots: readonly string[] = slots, orderedOrdinals: readonly bigint[] = ordinals;
    await enqueue(entry, async session => {
      const result = await session.client.query({ name: entry.statementPrefix + '_append',
        text: `WITH selected AS (
          SELECT DISTINCT ON (ordinal) ordinal,slot
          FROM unnest($2::bigint[],$4::uuid[]) WITH ORDINALITY source(ordinal,slot,position)
          ORDER BY ordinal,position DESC
        )
        INSERT INTO ${entry.rows}(view_id,"Ordinal",scope_id,slot_id)
        SELECT $1,selected.ordinal,state.scope_id,state.slot_id FROM selected
        JOIN ${entry.states} state ON state.scope_id=$3 AND state.slot_id=selected.slot
        ON CONFLICT(view_id,"Ordinal") DO UPDATE SET scope_id=EXCLUDED.scope_id,slot_id=EXCLUDED.slot_id`,
        values: [this.id, orderedOrdinals, entry.id, orderedSlots] });
      if (result.rowCount !== new Set(orderedOrdinals).size) throw new TypeError('The slot belongs to a different or released cohort.');
    });
    return slots;
  }
  async capture(item: unknown, { ordinal }: { ordinal?: bigint } = {}) {
    if(typeof ordinal!=='bigint'||ordinal<=0n)throw new TypeError('A positive bigint ordinal is required.');
    return this.appendSlot(await this.captureSlot(item),{ordinal});
  }
  /** Copy the TEMP selection on its own autocommitted session before disposal.
   * Only the selection is copied; all retained views share the captured slots. */
  async view({ session, plan }: { session: NativeLinkSession; plan: SlotSelection }) {
    active(this);await flush(this.entry);
    if(!session?.connectionSession||session.inTransaction||typeof plan?.text!=='string'||!Array.isArray(plan.values))throw new TypeError('A checked-out nontransaction selection session is required.');
    const id=randomUUID(),offset=plan.values.length;
    await session.client.query({text:`INSERT INTO ${this.entry.rows}(view_id,"Ordinal",scope_id,slot_id)
      SELECT $${offset+1},source."Ordinal",$${offset+2},source."SlotKey" FROM (${plan.text}) source
      JOIN ${this.entry.states} state ON state.scope_id=$${offset+2} AND state.slot_id=source."SlotKey" ORDER BY source."Ordinal"`,values:[...plan.values,id,this.entry.id]});
    return new NativeItemCohort(this.entry,id);
  }
  async count() {
    active(this);
    await flush(this.entry);
    return this.entry.scope.run(async session => BigInt((await session.client.query<{ count: SlotOrdinal }>(
      `SELECT count(*) AS count FROM ${this.entry.rows} WHERE view_id=$1`, [this.id])).rows[0].count));
  }
  /** Read a captured slot at its consumption boundary, including observations
   * made by earlier callbacks. This never reloads the native repository row. */
  async withSlot<Result>(slot: string, operation: (item: NativeItemEntity) => Work<Result>): Promise<Result> {
    active(this);
    if (typeof slot !== 'string' || typeof operation !== 'function') throw new TypeError('An owned slot and callback are required.');
    const retained = this.retain(), entry = this.entry;
    let owner: NativeItemLease | undefined, failure: unknown, failed = false;
    try {
      await flush(entry);
      const source = await entry.resolveSourceSlot?.(slot);
      if (source != null && typeof source !== 'function') throw new TypeError('A captured slot source must supply a borrowing callback.');
      if (source) return await source(async item => {
        const captured = entry.slots.get(item) === slot;
        owner = acquireNativeItemLinkOwner(item);
        materialized(entry,item,slot);
        entry.slots.set(item, slot);
        if (!captured) observe(entry, item, slot);
        return operation(item);
      });
      const item = await entry.scope.run(async session => {
        const row = (await session.client.query<Pick<SlotRow, 'state'>>({ name: entry.statementPrefix + '_read',
          text: `SELECT state FROM ${entry.states} WHERE scope_id=$1 AND slot_id=$2`, values: [entry.id, slot] })).rows[0];
        if (!row) throw new TypeError('The slot belongs to a different or released cohort.');
        const state = deserializeState(row.state), live = entry.resolveLiveItem?.(state.values.Id, slot);
        const reused = live && entry.slots.get(live) === slot;
        const value = reused ? live : await restoreNativeItemState(state, {}, { linkedChildren: entry.links, session });
        if (reused) await restoreEvictedNativeItemLinks(value, state, { linkedChildren: entry.links, session });
        owner = acquireNativeItemLinkOwner(value);
        materialized(entry,value,slot);
        entry.slots.set(value, slot);
        if (!reused) observe(entry, value, slot);
        return value;
      });
      return await operation(item);
    } catch (error) { failure = error; failed=true; throw error; }
    finally {
      const errors: unknown[] = [];
      for (const cleanup of [() => owner?.release(), () => entry.links.flushReleases(), () => retained.release()]) {
        try { await cleanup(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(failed ? [failure, ...errors] : errors,
        failureMessage(failure, 'Typed slot ownership cleanup failed.'), failed ? { cause: failure } : undefined);
    }
  }
  async withSlots<Result>(slots: readonly string[],
    operation: (item: NativeItemEntity, slot: string) => Work<Result>): Promise<Result[]> {
    active(this);
    if (!Array.isArray(slots) || slots.length > 128 || typeof operation !== 'function') throw new TypeError('Typed slot pages require at most 128 slots and a callback.');
    const retained = this.retain(), entry = this.entry;
    const owners: NativeItemLease[] = [];
    let failure: unknown, failed = false;
    try {
      await flush(entry);
      const revision = entry.revision;
      const slotsToRead: readonly string[] = slots;
      const rows = slotsToRead.length ? await entry.scope.run(async session => (await session.client.query<SlotRow>(
        `SELECT slot_id,state FROM ${entry.states} WHERE scope_id=$1 AND slot_id::text=ANY($2::text[])`,
        [entry.id, slotsToRead.filter(slot => typeof slot === 'string')])).rows) : [];
      const states = new Map(rows.map(row => [row.slot_id, row.state]));
      const results: Result[] = [];
      for (const slot of slotsToRead) {
        if (typeof slot !== 'string') throw new TypeError('An owned slot and callback are required.');
        await flush(entry);
        const source = await entry.resolveSourceSlot?.(slot);
        if (source != null && typeof source !== 'function') throw new TypeError('A captured slot source must supply a borrowing callback.');
        if (source) {
          results.push(await source(async item => {
            const captured = entry.slots.get(item) === slot;
            owners.push(acquireNativeItemLinkOwner(item));
            materialized(entry,item,slot);
            entry.slots.set(item,slot);
            if (!captured) observe(entry,item,slot);
            return operation(item,slot);
          }));
          continue;
        }
        const item = await entry.scope.run(async session => {
          // A preceding callback may mutate this or another captured item.
          // Read its current SQL state instead of an earlier page snapshot.
          const bytes = entry.revision === revision && states.has(slot) ? states.get(slot)
            : (await session.client.query<Pick<SlotRow, 'state'>>(
              `SELECT state FROM ${entry.states} WHERE scope_id=$1 AND slot_id=$2`, [entry.id, slot])).rows[0]?.state;
          if (!bytes) throw new TypeError('The slot belongs to a different or released cohort.');
          const state = deserializeState(bytes), live = entry.resolveLiveItem?.(state.values.Id,slot);
          const reused = live && entry.slots.get(live) === slot;
          const value = reused ? live : await restoreNativeItemState(state,{}, {linkedChildren:entry.links,session});
          if (reused) await restoreEvictedNativeItemLinks(value,state,{linkedChildren:entry.links,session});
          owners.push(acquireNativeItemLinkOwner(value));
          materialized(entry,value,slot);
          entry.slots.set(value,slot);
          if (!reused) observe(entry,value,slot);
          return value;
        });
        results.push(await operation(item,slot));
      }
      return results;
    } catch (error) { failure = error; failed=true; throw error; }
    finally {
      const errors: unknown[] = [];
      for (const cleanup of [...owners.map(owner => () => owner.release()), () => entry.links.flushReleases(), () => retained.release()]) {
        try { await cleanup(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(failed ? [failure,...errors] : errors,
        failureMessage(failure, 'Typed slot page ownership cleanup failed.'), failed ? { cause: failure } : undefined);
    }
  }
  async page({ after = 0n, limit = 128 }: SlotPageOptions = {}) {
    active(this);if(typeof after!=='bigint'||after<0n||!Number.isInteger(limit)||limit<1||limit>128)throw new TypeError('Typed pages require a bigint cursor and limit from 1 to 128.');
    const retained = this.retain(), entry = this.entry;
    const owners: NativeItemLease[] = [];
    let releasing: Promise<void> | undefined;
    const release = (primary?: unknown, failed = false) => releasing ??= (async () => {
      const errors: unknown[] = [];
      for(const cleanup of [...owners.map(owner=>()=>owner.release()),()=>entry.links.flushReleases(),()=>retained.release()]){
        try{await cleanup();}catch(error){errors.push(error);}
      }
      if (errors.length) throw new AggregateError(failed ? [primary, ...errors] : errors,
        failureMessage(primary, 'Typed page ownership cleanup failed.'), failed ? { cause: primary } : undefined);
    })();
    try {
      await flush(entry);
      const items = new Map<string, NativeItemEntity>(), entries: CohortItem[] = [];
      const rows = await entry.scope.run(async session => (await session.client.query<SlotRow & { Ordinal: SlotOrdinal }>(
        `SELECT cohort."Ordinal",cohort.slot_id,state.state FROM ${entry.rows} cohort
        JOIN ${entry.states} state ON state.scope_id=cohort.scope_id AND state.slot_id=cohort.slot_id
        WHERE cohort.view_id=$1 AND cohort."Ordinal">$2 ORDER BY cohort."Ordinal" LIMIT $3`,[this.id,after,limit])).rows);
      for(const row of rows){
        let item=items.get(row.slot_id);
        if(!item){
          const source=await entry.resolveSourceSlot?.(row.slot_id);
          if(source!=null&&typeof source!=='function')throw new TypeError('A captured slot source must supply a borrowing callback.');
          if(source) {
            item = await source(value => {
              const captured=entry.slots.get(value)===row.slot_id;
              owners.push(acquireNativeItemLinkOwner(value));
              materialized(entry,value,row.slot_id);
              entry.slots.set(value,row.slot_id);if(!captured)observe(entry,value,row.slot_id);
              return value;
            });
            items.set(row.slot_id,item);
            entries.push({Ordinal:BigInt(row.Ordinal),item});continue;
          }
          const state = deserializeState(row.state), live = entry.resolveLiveItem?.(state.values.Id, row.slot_id);
          const reused=live&&entry.slots.get(live)===row.slot_id;
          item=await entry.scope.run(async session=>{
            const value=reused?live:await restoreNativeItemState(state,{}, {linkedChildren:entry.links,session});
            if(reused)await restoreEvictedNativeItemLinks(value,state,{linkedChildren:entry.links,session});
            return value;
          });
          owners.push(acquireNativeItemLinkOwner(item));
          materialized(entry,item,row.slot_id);
          items.set(row.slot_id,item);entry.slots.set(item,row.slot_id);
          if(!reused)observe(entry,item,row.slot_id);
        }
        entries.push({Ordinal:BigInt(row.Ordinal),item});
      }
      return Object.freeze({entries,release:()=>release()});
    } catch(error){await release(error,true);throw error;}
  }
  async release(){
    if(this.released)return;this.released=true;
    const entry=this.entry;if(--entry.references)return;
    for (const token of entry.observers) {
      token.deref()?.release();
      cohortSubscriptions.unregister(token);
    }
    entry.observers.clear();
    const failures: unknown[] = [];
    try{await entry.tail;}catch(error){failures.push(error);}
    try{await entry.scope.run(async session=>{
      // Retained pages share this entry. External warm owners must outlive
      // those pages and release while the last admitted SQL scope still runs.
      for(const release of [()=>entry.onRelease?.({session}),
        ()=>session.client.query(`DELETE FROM ${entry.rows} WHERE scope_id=$1`,[entry.id]),
        ()=>session.client.query(`DELETE FROM ${entry.states} WHERE scope_id=$1`,[entry.id]),
        ()=>entry.links.releaseStateScope(entry.id,{session}),()=>entry.links.flushReleases({session})]){
        try{await release();}catch(error){failures.push(error);}
      }
    });}catch(error){failures.push(error);}finally{entry.stateCache.clear();try{entry.scope.release();}catch(error){failures.push(error);}}
    if(failures.length)throw new AggregateError(failures,'Typed cohort release failed.');
  }
}
export type { NativeItemCohort };
export async function createNativeItemCohort({ linkedChildren, resolveLiveItem, resolveSourceSlot, onRelease, onMaterialize }: CohortOptions) {
  if(resolveLiveItem!==undefined&&typeof resolveLiveItem!=='function')throw new TypeError('A live slot resolver must be a function.');
  if(onRelease!==undefined&&typeof onRelease!=='function')throw new TypeError('A cohort release hook must be a function.');
  if(resolveSourceSlot!==undefined&&typeof resolveSourceSlot!=='function')throw new TypeError('A captured slot source resolver must be a function.');
  if(onMaterialize!==undefined&&typeof onMaterialize!=='function')throw new TypeError('A synchronous materialization hook is required.');
  // Reuse only the SQL definition on each physical connection. The runtime
  // table identity prevents collisions across repositories; write arity keeps
  // every bounded VALUES shape distinct. All executions bind their live values.
  const entry: CohortEntry = {
    id: randomUUID(), links: linkedChildren, resolveLiveItem, resolveSourceSlot, onRelease, onMaterialize,
    scope: linkedChildren.admitScope(), slots: new WeakMap(), stateCache: new Map(), observers: new Set(),
    tail: Promise.resolve(), references: 0, error: null, errorPresent: false, revision: 0,
    statementPrefix: 'mm_cohort_' + linkedChildren.schemaName,
    states: `${q(linkedChildren.schemaName)}.item_states`, rows: `${q(linkedChildren.schemaName)}.item_cohorts`,
  };
  return new NativeItemCohort(entry);
}
