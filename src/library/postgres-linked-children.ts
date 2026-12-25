import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { PostgresDatabase, postgresPoolOptions } from '../database/postgres.js';
import type { PostgresQuery, PostgresQueryArguments, PostgresRow } from '../database/postgres-contracts.js';
import type { ItemQuerySql } from '../database/postgres-item-query-contracts.js';
import { quoteIdentifier as q,tableDefinition } from '../database/model.js';
import { decodeValue } from '../database/values.js';
import { nativeTextBytes, decodeNativeTextBytes } from '../database/native-text.js';
import type { NativeTextCell } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { nativeGuid } from '../users/native.js';
import { clrTrim } from '../metadata/whitespace.js';
import { createNativeResourceGraph } from './native-resource-graph.js';
import type { GraphLinkOwner } from './native-resource-graph.js';
import type { CohortLinkStore } from './native-item-cohort.js';
import type { NativeItemEntity, NativeItemLease, NativeItemLinkHandle, NativeLinkPin, NativeLinkSession, NativeResourceGraphContract } from './native-item-entity-contracts.js';
import { mapRecord } from './records.js';
import { failureProperty, operationFailure as linkOperationFailure, withCleanup } from '../core/operation-failure.js';

type Work<Result> = Result | PromiseLike<Result>;
type SessionOptions<Session = NativeLinkSession> = { session?: Session | null };
type ScopedSession = NativeLinkSession & Pick<PostgresDatabase, 'schemaName'>;
type WriteSession = ScopedSession & Pick<PostgresDatabase, 'controlSchema'>;
type TransactionSession = NativeLinkSession & Pick<PostgresDatabase, 'transaction'>;
export type PageOptions = SessionOptions & { after?: bigint; limit?: number };
type RelationOptions = { session: NativeLinkSession; parentId?: string | NativeTextCell | null; plan: ItemQuerySql };
type StagedSet = { id: string; references: number };
type HandleOperation = { baseReleased: boolean; tokens: Set<object> };
type RevisionObserver = (handle: LinkedChildrenHandle) => void;
type Numeric = number | string | bigint;
type RawLinkRow = { Ordinal: Numeric; ItemId: Buffer | null; Type: number; Path: Buffer | null; LibraryItemId: Buffer | null };
type LinkedChildRow = { Ordinal: bigint; ItemId: string | null; Type: number; Path: string | null; LibraryItemId: string | null };
type InputLink = { ItemId?: string | NativeTextCell | null; Type?: number | string | null;
  Path?: string | NativeTextCell | null; LibraryItemId?: string | NativeTextCell | null };
type BufferedLink = Omit<InputLink, 'Type'> & { Ordinal: bigint; Type: number };
type LinkedWriter = {
  append(link: InputLink): Promise<void>; readonly count: bigint;
  abort(): Promise<void>; finish(): Promise<NativeLinkSequence>;
};
type LinkStoreOptions = { database: PostgresDatabase; relationDatabase?: PostgresDatabase; runtimeId?: string };
type FolderLinkItem = Pick<NativeItemEntity, 'Id' | 'Type' | 'Name'> & {
  LinkedChildrenLoaded?: boolean; LinkedChildren?: unknown;
};
type PersistOptions = {
  reversePath?(value: string): string | null | undefined;
  logger?: { warn?(message: string, ...args: unknown[]): unknown };
};

const linkKey = Symbol('linked-child owner');
const handles = new WeakMap<object, { store: PostgresLinkedChildrenStore; entry: StagedSet; revision: bigint; released: boolean }>();
function linkState(handle: object) {
  const state = handles.get(handle);
  if (!state) throw new TypeError('An owned linked-child handle is required.');
  return state;
}
export function queueLinkRelease(handle: NativeItemLinkHandle) { linkState(handle).store.queueRelease(handle); }
export function linkResourceGraph(handle: NativeItemLinkHandle): NativeResourceGraphContract | undefined { return linkState(handle).store.resourceGraph; }
const revisionObservers = new WeakMap<LinkedChildrenHandle, Set<RevisionObserver>>();
const pageSize = 128;
const fields = '"Ordinal", "ItemId", "Type", "Path", "LibraryItemId"';
const runtimeSchemaPattern = '^mm_links_[a-f0-9]{32}$';
const runtimeSchemaMarker = 'MediaManager linked children runtime lease v1';
const runtimeLeasePrefix = 'mediamanager:linked-children:';
const ownedRuntimeSchema = `nspname ~ '${runtimeSchemaPattern}' AND nspowner=(SELECT oid FROM pg_roles WHERE rolname=current_user)
  AND obj_description(oid, 'pg_namespace')=$1`;
export const EMPTY_NATIVE_LINKS = Object.freeze({ kind: 'empty-native-links' });
type EmptyLinkSelection = typeof EMPTY_NATIVE_LINKS;
export type NativeLinkSequence = LinkedChildrenHandle | EmptyLinkSelection;
export function isLinkedChildrenHandle(value: unknown): value is LinkedChildrenHandle {
  return value !== null && typeof value === 'object' && handles.has(value);
}
const requirePlan = (plan: ItemQuerySql) => {
  if (!plan || typeof plan.text !== 'string' || !Array.isArray(plan.values)) throw new TypeError('An ordered SQL link relation is required.');
  return plan;
};
const sessionValid = (session: NativeLinkSession | null | undefined): session is NativeLinkSession =>
  session?.dialect === 'postgres' && session.connectionSession === true && typeof session.client?.query === 'function';
function discardSession(session: NativeLinkSession, error: unknown) {
  if (typeof session.discardConnection !== 'function') throw new TypeError('The link session cannot discard its connection.');
  session.discardConnection(error);
}
const encode = (value: unknown) => value == null ? null : nativeTextBytes(value);
const decode = (value: unknown) => value == null ? null : decodeNativeTextBytes(value, 'runtime');
const immutablePlan = (text: string, values: unknown[] = []): ItemQuerySql => Object.freeze({ text, values: Object.freeze(values) });
const rebase = (plan: ItemQuerySql, offset: number) => plan.text.replace(/\$(\d+)\b/gu, (_, value: string) => '$' + (Number(value) + offset));
export const emptyLinkedChildrenPlan = () => immutablePlan(`SELECT NULL::bigint AS "Ordinal", NULL::bytea AS "ItemId",
  0::integer AS "Type", NULL::bytea AS "Path", NULL::bytea AS "LibraryItemId" WHERE FALSE`);

class LinkedChildrenHandle implements NativeItemLinkHandle {
  // The entity and its links may be observed by a metadata provider. Neither
  // the connection owner nor mutable reference counts belong on that object.
  constructor(key: typeof linkKey, store: PostgresLinkedChildrenStore, entry: StagedSet, revision = 0n) {
    if (key !== linkKey) throw new TypeError('Linked-child handles are created by their owner.');
    handles.set(this, { store, entry, revision, released: false });
    entry.references += 1;
    Object.freeze(this);
  }
  get entry() { return Object.freeze({ ...linkState(this).entry }); }
  get revision() { return linkState(this).revision; }
  get released() { return linkState(this).released; }
  retain(): LinkedChildrenHandle { return linkState(this).store.retain(this); }
  observe(listener: RevisionObserver): NativeItemLease {
    if (typeof listener !== 'function') throw new TypeError('A relation revision observer is required.');
    let observers = revisionObservers.get(this);
    if (!observers) revisionObservers.set(this, observers = new Set());
    observers.add(listener);
    let released = false;
    return Object.freeze({ release: () => {
      if (released) return;
      released = true;
      observers.delete(listener);
    } });
  }
  count() { return linkState(this).store.count(this); }
  pages({ after, limit }: Pick<PageOptions, 'after' | 'limit'> = {}) { return linkState(this).store.pages(this, { after, limit }); }
  release() { return linkState(this).store.release(this); }
  toJSON() { throw new TypeError('Live SQL links must be captured as an explicitly pinned state token.'); }
}
Object.freeze(LinkedChildrenHandle.prototype);

/** One private runtime schema owns raw native sequences across pool sessions.
 * It is separate from the 31 native exchange tables. Members never reside in
 * Node: handles contain set/revision metadata, pages contain at most 128 rows.
 * Initialize before cold hydration/importers; close only after consumers drain. */
export class PostgresLinkedChildrenStore implements CohortLinkStore, GraphLinkOwner {
  #entries = new Map<string, StagedSet>();
  #pendingReleases = new Set<StagedSet>();
  #ownedReleases = new Set<Promise<unknown>>();
  #ownedReleaseErrors: unknown[] = [];
  #handleOperations = new WeakMap<LinkedChildrenHandle, HandleOperation>();
  #mutationTails = new WeakMap<LinkedChildrenHandle, Promise<void>>();
  #closed = false;
  #initialized = false;
  #ownDatabase: boolean;
  #schemaLease?: pg.Client;
  #leaseError: unknown;
  #operations = new Set<Promise<unknown>>();
  #operationContext = new AsyncLocalStorage<PostgresLinkedChildrenStore>();
  #closing = false;
  #closePromise?: Promise<void>;
  #drainWaiters = new Set<() => void>();
  declare database: PostgresDatabase;
  declare relationDatabase: PostgresDatabase;
  declare runtimeId: string;
  declare schemaName: string;
  declare sets: string;
  declare rows: string;
  declare pins: string;
  declare resourceGraph?: Awaited<ReturnType<typeof createNativeResourceGraph>>;

  constructor({ database, relationDatabase, runtimeId = randomUUID() }: LinkStoreOptions) {
    if (database?.dialect !== 'postgres' || typeof database.withConnection !== 'function') throw new TypeError('SQL links require a pooled PostgreSQL database.');
    if (relationDatabase) {
      if (relationDatabase.dialect !== 'postgres' || typeof relationDatabase.withConnection !== 'function'
        || typeof relationDatabase.runDetached !== 'function') throw new TypeError('A separate relation connection owner is required.');
      this.relationDatabase = relationDatabase; this.#ownDatabase = false;
    } else {
      if (!database.pool?.options) throw new TypeError('The runtime link repository requires the native database pool configuration.');
      // Independent admission avoids nested AsyncLocalStorage reuse and a
      // deadlock when every native request connection is already checked out.
      const pool = new pg.Pool({ ...postgresPoolOptions(database.pool), max: 1 });
      this.relationDatabase = new PostgresDatabase(pool, database.schemaName);
      const native = database.root ?? database, relations = this.relationDatabase;
      // Reuse the actual query observer while pinning its forwarding facade to
      // the relation connection, never the enclosing read-only native request.
      Object.defineProperty(relations, 'queryHook', { configurable: false, get: (): PostgresQuery | null => {
        const observer = native.queryHook;
        if (observer == null) return null;
        return <Row extends object>(...args: PostgresQueryArguments) => {
          const nativeContext = native.operationContext, queryContext = native.queryHookContext;
          if (!nativeContext || !queryContext || !relations.operationContext) {
            throw new TypeError('A pooled query observer requires its connection context.');
          }
          const invoke = observer<Row>;
          const runObserver = () => queryContext.run(true, () => invoke.call(native.client, ...args));
          const relationSession = relations.operationContext.getStore();
          return relationSession ? nativeContext.run(relationSession, runObserver) : nativeContext.exit(runObserver);
        };
      } });
      this.#ownDatabase = true;
    }
    this.database = database;
    this.runtimeId = runtimeId;
    this.schemaName = 'mm_links_' + runtimeId.replaceAll('-', '');
    if (!new RegExp(runtimeSchemaPattern, 'u').test(this.schemaName)) throw new TypeError('A UUID runtime identity is required.');
    this.sets = `${q(this.schemaName)}.sets`;
    this.rows = `${q(this.schemaName)}.rows`;
    this.pins = `${q(this.schemaName)}.pins`;
  }
  #active(owned = false) {
    if (this.#closed || !this.#initialized || !owned && this.#closing && this.#operationContext.getStore() !== this) {
      throw new Error('SQL link runtime is not active.');
    }
    if (!owned && this.#leaseError && this.#operationContext.getStore() !== this) {
      throw new Error('The SQL link runtime lost its schema lease.', { cause: this.#leaseError });
    }
  }
  #run<Result>(operation: () => Promise<Result>): Promise<Result>;
  #run<Result>(operation: () => Work<Result>): Work<Result>;
  #run<Result>(operation: () => Work<Result>): Work<Result> {
    this.#active(true);
    if (this.#operationContext.getStore() === this) return operation();
    const pending = this.#operationContext.run(this, () => Promise.resolve().then(operation));
    this.#operations.add(pending);
    const finished = () => { this.#operations.delete(pending); this.#changed(); };
    pending.then(finished, finished);
    return pending;
  }
  #changed() {
    for (const resolve of this.#drainWaiters) resolve();
    this.#drainWaiters.clear();
  }
  #lease(owned = false) {
    this.#active(owned);
    const { promise: pending, resolve: release } = Promise.withResolvers<void>();
    this.#operations.add(pending);
    let released = false;
    return () => { if (released) return; released = true; this.#operations.delete(pending); release(); this.#changed(); };
  }
  #using<Result>(session: null | undefined, operation: (database: PostgresDatabase) => Work<Result>): Promise<Result>;
  #using<Result, Session extends NativeLinkSession = PostgresDatabase>(session: Session | null | undefined,
    operation: (database: Session | PostgresDatabase) => Promise<Result>): Promise<Result>;
  #using<Result, Session extends NativeLinkSession = PostgresDatabase>(session: Session | null | undefined,
    operation: (database: Session | PostgresDatabase) => Work<Result>): Work<Result> {
    return this.#run(() => {
      if (session != null) {
        if (!sessionValid(session)) throw new TypeError('A checked-out PostgreSQL session is required.');
        return operation(session);
      }
      return this.relationDatabase.withConnection(operation);
    });
  }

  async #reapSchemas(lease: pg.Client) {
    await lease.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    try {
      const { rows } = await lease.query<{ oid: number; nspname: string }>(`WITH marked AS MATERIALIZED (
          SELECT oid, nspname FROM pg_namespace WHERE ${ownedRuntimeSchema} AND nspname<>$2
        ) SELECT oid, nspname FROM marked WHERE pg_try_advisory_xact_lock(hashtextextended($3 || nspname, 0))`,
      [runtimeSchemaMarker, this.schemaName, runtimeLeasePrefix]);
      for (const { oid, nspname } of rows) {
        // Another reaper may have removed this namespace between the catalog
        // snapshot and lock acquisition. Recheck ownership on the locked name.
        const current = await lease.query<{ '?column?': number }>(`SELECT 1 FROM pg_namespace WHERE ${ownedRuntimeSchema} AND oid=$2 AND nspname=$3`,
          [runtimeSchemaMarker, oid, nspname]);
        if (current.rowCount) await lease.query(`DROP SCHEMA ${q(nspname)} CASCADE`);
      }
      await lease.query('COMMIT');
    } catch (error) {
      try { await lease.query('ROLLBACK'); }
      catch (cleanup) { throw linkOperationFailure([error, cleanup], 'SQL link schema reclamation failed.'); }
      throw error;
    }
  }

  async initialize() {
    if (this.#closed || this.#schemaLease) throw new Error('SQL link runtime initializes exactly once.');
    const lease = this.#schemaLease = new pg.Client(postgresPoolOptions(this.relationDatabase.pool));
    lease.on('error', (error: unknown) => { this.#leaseError ??= error; });
    lease.on('end', () => { if (!this.#closing) this.#leaseError ??= new Error('The SQL link lease connection ended.'); });
    try {
      await lease.connect();
      await lease.query('SET search_path TO pg_catalog; SET idle_session_timeout = 0');
      await this.#reapSchemas(lease);
      const { rows } = await lease.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
        [runtimeLeasePrefix + this.schemaName]);
      if (!rows[0].locked) throw new Error('The SQL link runtime schema is already leased.');
      await lease.query(`CREATE SCHEMA ${q(this.schemaName)};
        COMMENT ON SCHEMA ${q(this.schemaName)} IS '${runtimeSchemaMarker}';
        CREATE TABLE ${this.sets} (id uuid PRIMARY KEY, parent_id bytea NOT NULL, max_revision bigint NOT NULL DEFAULT 0);
        CREATE TABLE ${this.rows} (set_id uuid NOT NULL REFERENCES ${this.sets}(id) ON DELETE CASCADE,
          "Ordinal" bigint NOT NULL CHECK ("Ordinal">0), "ItemId" bytea, "Type" integer NOT NULL,
          "Path" bytea, "LibraryItemId" bytea, revision bigint NOT NULL DEFAULT 0,
          PRIMARY KEY (set_id, "Ordinal", revision));
        CREATE TABLE ${this.pins} (scope_id uuid NOT NULL, slot_id bytea NOT NULL,
          set_id uuid NOT NULL REFERENCES ${this.sets}(id), revision bigint NOT NULL,
          PRIMARY KEY(scope_id,slot_id));
        CREATE TABLE ${q(this.schemaName)}.item_states (scope_id uuid NOT NULL,slot_id uuid NOT NULL,
          state bytea NOT NULL,"Id" bytea NOT NULL,"OfficialRating" bytea,"CustomRating" bytea,"Name" bytea,"Path" bytea,"NativeType" bytea,
          "PhysicalLocations" bytea[],"PreferredCountry" bytea,"Tags" bytea[],"FileSystemPathKey" bytea,"EndDateTicks" bigint,"HasRemoteImage" boolean,PRIMARY KEY(scope_id,slot_id));
        CREATE TABLE ${q(this.schemaName)}.item_cohorts (view_id uuid NOT NULL,"Ordinal" bigint NOT NULL,
          scope_id uuid NOT NULL,slot_id uuid NOT NULL,PRIMARY KEY(view_id,"Ordinal"));
        CREATE TABLE ${q(this.schemaName)}.folder_child_ids (scope_id uuid NOT NULL,"Ordinal" bigint NOT NULL,
          "Id" bytea NOT NULL,PRIMARY KEY(scope_id,"Ordinal"));
        CREATE INDEX ON ${this.pins}(set_id);
        CREATE INDEX ON ${q(this.schemaName)}.item_cohorts(scope_id);`);
      this.#initialized = true;
      this.resourceGraph = await createNativeResourceGraph({ linkedChildren: this });
    } catch (error) {
      try { await this.close(); }
      catch (cleanup) { throw linkOperationFailure([error, cleanup], 'SQL link runtime initialization failed.'); }
      throw error;
    }
  }
  check(handle: unknown): asserts handle is LinkedChildrenHandle {
    this.#active(true);
    if (!isLinkedChildrenHandle(handle) || linkState(handle).store !== this || handle.released) throw new TypeError('A live handle from this runtime is required.');
  }
  #handle(id: string, revision = 0n): LinkedChildrenHandle {
    let entry = this.#entries.get(id);
    if (!entry) { entry = { id, references: 0 }; this.#entries.set(id, entry); }
    return new LinkedChildrenHandle(linkKey, this, entry, revision);
  }
  retain(handle: LinkedChildrenHandle): LinkedChildrenHandle;
  retain(handle: unknown): NativeLinkSequence;
  retain(handle: unknown): NativeLinkSequence {
    if (handle === EMPTY_NATIVE_LINKS) { this.#active(true); return EMPTY_NATIVE_LINKS; }
    this.check(handle); return this.#handle(handle.entry.id, handle.revision);
  }
  /** Keep the exact mutable branch alive across awaits. Retain is deliberately
   * different: it creates an immutable revision which may later fork. */
  admitHandleOperation<Selection>(handle: Selection) {
    return this.#admitHandleOperation(handle, false);
  }
  #admitHandleOperation<Selection>(handle: Selection, owned: boolean) {
    this.#active(owned);
    if (handle !== EMPTY_NATIVE_LINKS && handle !== null) this.check(handle);
    const releaseOwner = this.#lease(owned);
    let state: HandleOperation | undefined;
    const token = {};
    const member = isLinkedChildrenHandle(handle) ? handle : null;
    if (member) {
      state = this.#handleOperations.get(member);
      if (!state) this.#handleOperations.set(member, state = { baseReleased: false, tokens: new Set() });
      state.tokens.add(token);
    }
    let releasing: Promise<void> | undefined;
    return Object.freeze({ handle, release: () => releasing ??= this.#operationContext.run(this, async () => {
      try {
        if (!state || !member) return;
        state.tokens.delete(token);
        if (state.baseReleased && state.tokens.size === 0 && !member.released) {
          const entry = this.#releaseReference(member);
          // The original caller's session may already be returned or aborted.
          // Final operation release always collects on the relation owner.
          try { await this.#collect(entry); }
          catch (error) { this.#pendingReleases.add(entry); throw error; }
        }
      } finally { releaseOwner(); }
    }) });
  }
  plan(handle: unknown) {
    if (handle === EMPTY_NATIVE_LINKS) { this.#active(true); return emptyLinkedChildrenPlan(); }
    if (handle === null) throw Object.assign(new TypeError('A native folder link sequence cannot be null.'), { status: 500 });
    this.check(handle);
    return immutablePlan(`SELECT DISTINCT ON ("Ordinal") ${fields} FROM ${this.rows}
      WHERE set_id=$1 AND revision<=$2 ORDER BY "Ordinal", revision DESC`, [handle.entry.id, handle.revision]);
  }
  /** One autocommitted statement publishes a TEMP relation on its owning
   * session. It precedes repository persistence, so save rollback cannot erase
   * assigned members or a preceding successful link cache mutation. */
  async createFromSession({ session, parentId, plan }: RelationOptions): Promise<NativeLinkSequence> {
    return this.#publishFromSession({ session, parentId, plan });
  }
  async #publishFromSession({ session, parentId = '00000000000000000000000000000000', plan, omitEmpty = false }:
    RelationOptions & { omitEmpty?: boolean }): Promise<NativeLinkSequence> {
    this.#active(); requirePlan(plan);
    if (!sessionValid(session) || session.inTransaction) throw new TypeError('Raw link publication requires its current session before the repository transaction.');
    const id = randomUUID(), offset = plan.values.length;
    const ownerValues = `$${offset + 1},$${offset + 2}`;
    const members = omitEmpty ? 'members' : `(${plan.text})`;
    const owner = omitEmpty
      ? `SELECT $${offset + 1}::uuid,$${offset + 2}::bytea WHERE EXISTS (SELECT 1 FROM members)`
      : `VALUES (${ownerValues})`;
    return this.#using(session, async db => {
      const result = await db.client.query({ text: `WITH ${omitEmpty ? `members AS (${plan.text}), ` : ''}owned AS (
        INSERT INTO ${this.sets}(id,parent_id) ${owner} RETURNING id
      ) INSERT INTO ${this.rows}(set_id,${fields}) SELECT owned.id, source."Ordinal", source."ItemId",
        source."Type", source."Path", source."LibraryItemId" FROM ${members} source CROSS JOIN owned
        ORDER BY source."Ordinal"`, values: [...plan.values, id, encode(parentId)] });
      return omitEmpty && result.rowCount === 0 ? EMPTY_NATIVE_LINKS : this.#handle(id);
    });
  }
  createFromPlan({ parentId, plan }: Omit<RelationOptions, 'session'>) {
    return this.#using(null, session => this.createFromSession({ session, parentId, plan }));
  }
  /** Metadata's source-first concatenation uses one string key: a nonempty
   * Guid's normalized key, otherwise Path (null and empty share the empty key).
   * SQL owns deduplication and order; a replacing Playlist copies raw repeats. */
  async merge(source: unknown, target: unknown, { parentId, replace = false }:
    Pick<RelationOptions, 'parentId'> & { replace?: boolean; session?: NativeLinkSession | null } = {}) {
    this.#active();
    const incoming = this.plan(source ?? EMPTY_NATIVE_LINKS), existing = this.plan(target ?? EMPTY_NATIVE_LINKS);
    return this.#using(null, async db => {
      let plan = incoming;
      if (!replace) {
        const sql = nativeTextSql(db.schemaName);
        const key = `CASE WHEN ${sql.guidKey('"ItemId"')} <> '00000000000000000000000000000000'
          AND "ItemId" IS NOT NULL THEN convert_to(${sql.guidKey('"ItemId"')},'UTF8') ELSE COALESCE("Path",'\\x'::bytea) END`;
        plan = immutablePlan(`WITH combined AS (
          SELECT 0 AS source_order,source.* FROM (${incoming.text}) source UNION ALL
          SELECT 1 AS source_order,source.* FROM (${rebase(existing, incoming.values.length)}) source
        ), ranked AS (SELECT *,row_number() OVER(PARTITION BY ${key} ORDER BY source_order,"Ordinal") AS occurrence FROM combined)
        SELECT row_number() OVER(ORDER BY source_order,"Ordinal") AS "Ordinal","ItemId","Type","Path","LibraryItemId"
        FROM ranked WHERE occurrence=1 ORDER BY source_order,"Ordinal"`, [...incoming.values, ...existing.values]);
      }
      return this.createFromSession({ session: db, parentId, plan });
    });
  }
  /** BaseXmlSaver uses manual ItemIds and repository paths, independently of
   * live path-cache resolution. Own that projection before saver file I/O. */
  async xmlPaths(handle: unknown, { session, parentId, expandPath = value => value }:
    SessionOptions<ScopedSession> & Pick<RelationOptions, 'parentId'> & { expandPath?(value: string): unknown } = {}) {
    const raw = this.plan(handle);
    return this.#using(session, async (db: ScopedSession) => {
      if (db.inTransaction) throw new TypeError('XML path publication precedes repository save.');
      const sql = nativeTextSql(db.schemaName), items = `${q(db.schemaName)}.${q('BaseItems')}`;
      const manualCount = BigInt((await db.client.query<{ count: Numeric }>({
        text: `SELECT count(*) AS count FROM (${raw.text}) source WHERE "Type"=0`, values: [...raw.values]
      })).rows[0].count);
      const selected=q('mm_xml_items_'+randomUUID().replaceAll('-','')),valid=q('mm_xml_valid_'+randomUUID().replaceAll('-',''));
      await db.client.query({text:`CREATE TEMP TABLE ${selected} AS SELECT row_number() OVER(ORDER BY item."SortName") AS "__Ordinal",item.* FROM ${items} item
        WHERE EXISTS(SELECT 1 FROM (${raw.text}) source WHERE source."Type"=0 AND ${sql.guidKey('source."ItemId"')}<>'00000000000000000000000000000000'
          AND ${sql.guidKey('item."Id"')}=${sql.guidKey('source."ItemId"')})`,values:[...raw.values]});
      let materialized: NativeLinkSequence | undefined, writer: LinkedWriter | undefined, paths: NativeLinkSequence | undefined;
      let finishing = false, dropFailed = false, dropFailure: unknown;
      const errors: unknown[] = [];
      try{
      await db.client.query(`CREATE TEMP TABLE ${valid}(id bytea PRIMARY KEY,path bytea)`);
      // GetItemList maps the complete positive-ID batch before the saver opens
      // its plural node. Validate each frozen repository row in bounded pages;
      // paths and the complete membership remain SQL-owned.
      const columns=tableDefinition('BaseItems').columns;
      for(let after=0n;;){const rows=(await db.client.query<PostgresRow & { __Ordinal: Numeric }>(
        `SELECT * FROM ${selected} WHERE "__Ordinal">$1 ORDER BY "__Ordinal" LIMIT 128`,[after])).rows;
        if(!rows.length)break;for(const row of rows){const mapped=mapRecord(Object.fromEntries(columns.map(column=>[column.name,decodeValue(column,row[column.name],'postgres','runtime')])));
          if(mapped)await db.client.query(`INSERT INTO ${valid}(id,path) VALUES ($1,$2)`,[encode(mapped.Id),encode(mapped.Path)]);}
        after = BigInt(rows[rows.length - 1].__Ordinal);
      }
      const plan = immutablePlan(`SELECT source."Ordinal",source."ItemId",source."Type",item.path AS "Path",NULL::bytea AS "LibraryItemId"
        FROM (${raw.text}) source LEFT JOIN ${valid} item ON ${sql.guidKey('item.id')}=${sql.guidKey('source."ItemId"')}
        WHERE source."Type"=0 ORDER BY source."Ordinal"`, [...raw.values]);
      materialized = await this.createFromSession({ session: db, parentId, plan });
      writer = await this.createWriter({ session: db, parentId });
        for await (const page of this.pages(materialized, { session: db })) for (const row of page) {
          const value = row.Path == null ? null : expandPath(row.Path);
          if (typeof value === 'string' && clrTrim(value)) await writer.append({ ...row, Path: value });
        }
      finishing = true;
      paths = await writer.finish();
      } catch (error) { errors.push(error); }
      if (writer && !finishing) try { await writer.abort(); } catch (error) { errors.push(error); }
      if (materialized !== undefined) try { await this.release(materialized, { session: db }); } catch (error) { errors.push(error); }
      try { await db.client.query(`DROP TABLE IF EXISTS ${selected},${valid}`); }
      catch (error) { errors.push(error); dropFailed = true; dropFailure = error; }
      if (errors.length && paths !== undefined) try { await this.release(paths, { session: db }); } catch (error) { errors.push(error); }
      if (dropFailed) discardSession(db, dropFailure);
      if (errors.length) throw linkOperationFailure(errors, 'XML path projection failed to close.');
      return { manualCount, paths: paths ?? EMPTY_NATIVE_LINKS };
    });
  }
  storedPlan(session: ScopedSession, parentId: string) {
    if (!sessionValid(session)) throw new TypeError('Cold links require their authoritative PostgreSQL session.');
    const relation = `${q(session.schemaName)}.${q('LinkedChildren')}`;
    return immutablePlan(`SELECT row_number() OVER(ORDER BY "SortOrder") AS "Ordinal", "ChildId" AS "ItemId",
      "ChildType"::integer AS "Type", NULL::bytea AS "Path", NULL::bytea AS "LibraryItemId"
      FROM ${relation} WHERE ${nativeTextSql(session.schemaName).guidKey('"ParentId"')}=${nativeTextSql(session.schemaName).guidKey('$1::bytea')} ORDER BY "SortOrder"`, [encode(parentId)]);
  }
  async load(session: ScopedSession, parentId: string) {
    const source = { session, parentId, plan: this.storedPlan(session, parentId) };
    // Use one snapshot to detect and publish the members without allocating an
    // empty set. Nonempty writers own their assigned relation.
    return session.inTransaction ? this.createFromSnapshot(source) : this.#publishFromSession({ ...source, omitEmpty: true });
  }
  async createFromSnapshot({ session, parentId, plan: source }: RelationOptions): Promise<NativeLinkSequence> {
    this.#active();requirePlan(source);
    if(!sessionValid(session))throw new TypeError('The source snapshot requires its checked-out session.');
    if (!session.inTransaction) return this.createFromSession({ session, parentId, plan: source });
    // A READ ONLY request owns its source snapshot. A cursor pins that SELECT
    // snapshot across FETCH pages; a separate runtime connection commits the
    // owned relation, independently of a later request rollback.
    const cursor = q('mm_link_read_' + randomUUID().replaceAll('-', ''));
    return this.#run(async () => {
    await session.client.query({ text: `DECLARE ${cursor} NO SCROLL CURSOR FOR ${source.text}`, values: [...source.values] });
    const errors: unknown[] = [];
    let result: NativeLinkSequence | undefined;
    try {
    let rows = (await session.client.query<RawLinkRow>(`FETCH FORWARD 128 FROM ${cursor}`)).rows;
    // The cursor has observed the real source snapshot. An empty relation
    // needs no writer, mutable branch or independently owned SQL cache.
    if (!rows.length) result = EMPTY_NATIVE_LINKS;
    else result = await this.#using(null, async target => {
      const writer = await this.createWriter({ session: target, parentId });
      let finishing = false;
      try {
        for (;;) {
          for (const row of rows) await writer.append({ ItemId: decode(row.ItemId), Type: Number(row.Type), Path: decode(row.Path), LibraryItemId: decode(row.LibraryItemId) });
          rows = (await session.client.query<RawLinkRow>(`FETCH FORWARD 128 FROM ${cursor}`)).rows;
          if (!rows.length) break;
        }
        finishing = true;
        return await writer.finish();
      } catch (error) {
        if (!finishing) try { await writer.abort(); } catch (cleanup) { throw linkOperationFailure([error, cleanup], 'Snapshot publication failed.'); }
        throw error;
      }
    });
    } catch (error) { errors.push(error); }
    try { await session.client.query(`CLOSE ${cursor}`); } catch (error) { errors.push(error); }
    if (errors.length && result !== undefined) try { await this.release(result); } catch (error) { errors.push(error); }
    if (errors.length) throw linkOperationFailure(errors, 'Snapshot publication failed to close.');
    return result ?? EMPTY_NATIVE_LINKS;
    });
  }
  async page(handle: unknown, { session, after = 0n, limit = pageSize }: PageOptions = {}): Promise<LinkedChildRow[]> {
    if (typeof after !== 'bigint' || after < 0n || !Number.isInteger(limit) || limit < 1 || limit > pageSize) throw new TypeError('Link pages require a bigint cursor and limit from 1 to 128.');
    const plan = this.plan(handle), offset = plan.values.length;
    return this.#using(session?.inTransaction ? null : session, async database => {
      const result = await database.client.query<RawLinkRow>({ text: `SELECT * FROM (${plan.text}) source WHERE "Ordinal">$${offset + 1}
        ORDER BY "Ordinal" LIMIT $${offset + 2}`, values: [...plan.values, after, limit] });
      return result.rows.map(row => ({ ...row, Ordinal: BigInt(row.Ordinal), ItemId: decode(row.ItemId), Path: decode(row.Path), LibraryItemId: decode(row.LibraryItemId) }));
    });
  }
  async *pages(handle: unknown, options: PageOptions = {}): AsyncGenerator<LinkedChildRow[]> {
    const pinned = handle === EMPTY_NATIVE_LINKS ? EMPTY_NATIVE_LINKS : this.retain(handle);
    const errors: unknown[] = [];
    try {
      for (let after = 0n; ; ) {
        const page = await this.page(pinned, { ...options, after }); if (!page.length) return;
        yield page; after = page[page.length - 1].Ordinal;
      }
    } catch (error) { errors.push(error); }
    finally {
      if (isLinkedChildrenHandle(pinned)) try { await this.release(pinned, { session: options.session }); }
      catch (error) { errors.push(error); }
      if (errors.length) throw linkOperationFailure(errors, 'Linked-child pagination failed to close.');
    }
  }
  async count(handle: unknown, { session }: SessionOptions = {}) {
    const plan = this.plan(handle);
    return this.#using(session?.inTransaction ? null : session, async database => BigInt((await database.client.query<{ count: Numeric }>({
      text: `SELECT count(*) AS count FROM (${plan.text}) source`, values: [...plan.values]
    })).rows[0].count));
  }
  /** Preserve clone/captured revisions: append one cache version, forking only
   * if another live branch has already advanced the observed set revision. */
  recordResolution(handle: unknown, ordinal: bigint, itemId: string | null, options: SessionOptions<TransactionSession> = {}) {
    this.check(handle);
    const operation = this.#admitHandleOperation(handle, true);
    const preceding = this.#mutationTails.get(handle) ?? Promise.resolve();
    const pending = this.#run(() => preceding.then(() => this.#recordResolution(handle, ordinal, itemId, options)))
      .finally(() => operation.release());
    this.#mutationTails.set(handle, pending.catch(() => {}));
    return pending;
  }
  async #recordResolution(handle: LinkedChildrenHandle, ordinal: bigint, itemId: string | null,
    { session }: SessionOptions<TransactionSession> = {}) {
    this.check(handle);
    if (typeof ordinal !== 'bigint' || ordinal <= 0n) throw new TypeError('An existing raw link ordinal is required.');
    const state = linkState(handle), old = state.entry, observed = state.revision;
    const changed = await this.#using(session?.inTransaction ? null : session, async database => {
      if (database.inTransaction) throw new TypeError('Live link cache resolution must commit before the repository transaction.');
      return database.transaction(async db => {
        const result = await db.client.query<{ max_revision: Numeric }>(`SELECT max_revision FROM ${this.sets} WHERE id=$1 FOR UPDATE`, [old.id]);
        if (result.rows.length !== 1) throw new Error('Absent live link set.');
        let id = old.id, revision = observed;
        if (BigInt(result.rows[0].max_revision) !== observed) {
          id = randomUUID(); revision = 0n;
          await db.client.query(`INSERT INTO ${this.sets}(id,parent_id) SELECT $1,parent_id FROM ${this.sets} WHERE id=$2`, [id, old.id]);
          const plan = this.plan(handle);
          await db.client.query({ text: `INSERT INTO ${this.rows}(set_id,${fields}) SELECT $3,${fields} FROM (${plan.text}) source`, values: [...plan.values, id] });
        }
        const next = revision + 1n;
        const update = await db.client.query(`INSERT INTO ${this.rows}(set_id,${fields},revision)
          SELECT $1,"Ordinal",$4,"Type","Path","LibraryItemId",$5 FROM ${this.rows}
          WHERE set_id=$1 AND "Ordinal"=$2 AND revision<=$3 ORDER BY revision DESC LIMIT 1`, [id, ordinal, revision, encode(itemId), next]);
        if (update.rowCount !== 1) throw new Error('Absent raw link ordinal.');
        await db.client.query(`UPDATE ${this.sets} SET max_revision=$2 WHERE id=$1`, [id, next]);
        return { id, revision: next };
      });
    });
    if (handle.released) {
      if (changed.id !== old.id) {
        const orphan = { id: changed.id, references: 0 };
        await this.#collect(orphan, session);
      }
      return;
    }
    // Never publish an uncommitted branch. A clone retained during await keeps
    // the old immutable revision and continues to resolve independently.
    if (changed.id !== old.id) {
      const replacement = this.#handle(changed.id, changed.revision);
      old.references -= 1; state.entry = linkState(replacement).entry; linkState(replacement).released = true;
      await this.#collect(old, session);
    }
    state.revision = changed.revision;
    for(const observer of revisionObservers.get(handle)??[])observer(handle);
  }
  async pinState(handle: unknown, { session, scopeId, slotId }: SessionOptions & { scopeId?: string; slotId?: string }): Promise<NativeLinkPin> {
    this.check(handle);
    if (typeof scopeId !== 'string' || typeof slotId !== 'string') throw new TypeError('A linked state pin requires a scope and slot.');
    const snapshot = this.retain(handle);
    const setId = snapshot.entry.id, revision = snapshot.revision;
    return withCleanup(async () => {
      await this.#using(session?.inTransaction ? null : session, async db => {
        const previous = (await db.client.query<{ set_id: string }>(`SELECT set_id FROM ${this.pins} WHERE scope_id=$1 AND slot_id=$2`,
          [scopeId, encode(slotId)])).rows[0]?.set_id;
        await db.client.query(`INSERT INTO ${this.pins}(scope_id,slot_id,set_id,revision)
          VALUES ($1,$2,$3,$4) ON CONFLICT(scope_id,slot_id) DO UPDATE SET set_id=EXCLUDED.set_id,revision=EXCLUDED.revision`,
        [scopeId, encode(slotId), setId, revision]);
        if (previous && previous !== setId && !this.#entries.get(previous)?.references) {
          await db.client.query(`DELETE FROM ${this.sets} source WHERE id=$1
            AND NOT EXISTS(SELECT 1 FROM ${this.pins} pins WHERE pins.set_id=source.id)`, [previous]);
        }
      });
      return Object.freeze({ runtimeId: this.runtimeId, scopeId, slotId, setId, revision: revision.toString() });
    }, [() => this.release(snapshot, { session })], 'Linked state pin cleanup failed.');
  }
  async restoreState(token: NativeLinkPin | null, { session }: SessionOptions = {}): Promise<LinkedChildrenHandle> {
    if (token?.runtimeId !== this.runtimeId || !/^\d+$/u.test(token.revision)) throw new TypeError('State links belong to their active capturing runtime.');
    this.#active(true);
    const restored = this.#handle(token.setId, BigInt(token.revision));
    try {
      const present = await this.#using(session?.inTransaction ? null : session, async db => (await db.client.query<{ present: boolean }>(`SELECT EXISTS(SELECT 1 FROM ${this.pins}
        WHERE scope_id=$1 AND slot_id=$2 AND set_id=$3 AND revision=$4) AS present`,
        [token.scopeId, encode(token.slotId), token.setId, restored.revision])).rows[0].present);
      if (!present) throw new Error('The link state scope has been released.');
      return restored;
    } catch (error) {
      try { await this.release(restored, { session }); }
      catch (cleanup) { throw linkOperationFailure([error, cleanup], 'Linked state restoration and cleanup failed.'); }
      throw error;
    }
  }
  async #collect(entry: StagedSet, session?: NativeLinkSession | null) {
    if (entry.references !== 0 || this.#entries.get(entry.id)?.references) return;
    // Check local ownership after obtaining a connection as well: a retained
    // view arriving during await must not lose its underlying SQL relation.
    await this.#using(session?.inTransaction ? null : session, async db => {
      if (entry.references !== 0 || this.#entries.get(entry.id)?.references) return;
      await db.client.query(`DELETE FROM ${this.sets} source WHERE id=$1
        AND NOT EXISTS(SELECT 1 FROM ${this.pins} pins WHERE pins.set_id=source.id)`, [entry.id]);
      // Pins own their sets in SQL. Keeping zero-reference metadata here would
      // recreate an all-member Node registry when a large typed cohort pins
      // many folders. A restored pin creates only its current page's entry.
      if (entry.references === 0&&this.#entries.get(entry.id)===entry) this.#entries.delete(entry.id);
    });
  }
  #releaseReference(handle: LinkedChildrenHandle) {
    const state = linkState(handle);
    state.released = true; state.entry.references -= 1;
    this.#changed();
    return state.entry;
  }
  #requestRelease(handle: LinkedChildrenHandle) {
    const state = this.#handleOperations.get(handle);
    if (state) {
      if (state.baseReleased) return false;
      state.baseReleased = true;
      if (state.tokens.size) return false;
    }
    this.#releaseReference(handle);
    return true;
  }
  queueRelease(handle: unknown) {
    if (!isLinkedChildrenHandle(handle) || handle.released) return;
    this.#operationContext.run(this, () => {
      this.check(handle);
      if (this.#requestRelease(handle)) this.#pendingReleases.add(linkState(handle).entry);
    });
  }
  /** Register actual deferred resource cleanup before its entity owner exits.
   * This always owns a task, including when called inside an admitted operation
   * whose caller does not await the cleanup. Existing scopes remain usable
   * after close withdraws new admissions. */
  queueOwnedRelease<Result>(operation: () => Work<Result>): Promise<Result> {
    this.#active(true);
    if (typeof operation !== 'function') throw new TypeError('An owned resource release operation is required.');
    const pending = this.#operationContext.run(this, () => this.relationDatabase.runDetached(() => Promise.resolve().then(operation)));
    this.#ownedReleases.add(pending); this.#operations.add(pending);
    const settled = () => {
      this.#ownedReleases.delete(pending); this.#operations.delete(pending); this.#changed();
    };
    pending.then(settled, (error: unknown) => { this.#ownedReleaseErrors.push(error); settled(); });
    return pending;
  }
  async flushOwnedReleases() {
    while (this.#ownedReleases.size) await Promise.allSettled([...this.#ownedReleases]);
    if (this.#ownedReleaseErrors.length) throw new AggregateError(this.#ownedReleaseErrors, 'Owned SQL resource release failed.');
  }
  async release(handle: unknown, { session }: SessionOptions = {}): Promise<void> {
    if (handle === EMPTY_NATIVE_LINKS || handle === null || failureProperty(handle, 'released')) return;
    return this.#operationContext.run(this, async () => {
      this.check(handle);
      // Register the complete cleanup before withdrawing its final reference.
      // close() must not drop the schema while this admitted DELETE is pending.
      const releaseOperation = this.#lease();
      try {
        if (!this.#requestRelease(handle)) return;
        const { entry } = linkState(handle);
        try { await this.#collect(entry, session); }
        catch (error) { this.#pendingReleases.add(entry); throw error; }
      } finally { releaseOperation(); }
    });
  }
  async flushReleases({ session }: SessionOptions = {}) {
    if (!this.#pendingReleases.size) return;
    return this.#operationContext.run(this, async () => {
      const releaseOperation = this.#lease();
      try {
        const errors: unknown[] = [];
        for (const entry of this.#pendingReleases) {
          try { await this.#collect(entry, session); this.#pendingReleases.delete(entry); }
          catch (error) { errors.push(error); }
        }
        if (errors.length) throw new AggregateError(errors, 'SQL link ownership release failed.');
      } finally { releaseOperation(); }
    });
  }
  async releaseStateScope(scopeId: string, { session }: SessionOptions = {}) {
    await this.#using(session?.inTransaction ? null : session,async db=>{
      // The last scope owner has drained its writers. An actual empty SQL
      // relation has nothing to unpin or collect, including non-Folder slots.
      const pinned=(await db.client.query<{ present: boolean }>(
        `SELECT EXISTS(SELECT 1 FROM ${this.pins} WHERE scope_id=$1) AS present`,[scopeId])).rows[0].present;
      if(!pinned)return;
      const candidates=q('mm_unpin_'+randomUUID().replaceAll('-','')),protectedSets=q('mm_active_'+randomUUID().replaceAll('-',''));
      const errors: unknown[] = [];
      try{
        await db.client.query(`CREATE TEMP TABLE ${candidates} AS SELECT DISTINCT set_id FROM ${this.pins} WHERE scope_id=$1`,[scopeId]);
        await db.client.query(`CREATE TEMP TABLE ${protectedSets}(id uuid PRIMARY KEY)`);
        let batch: string[] = [];
        const write=async()=>{if(!batch.length)return;await db.client.query(`INSERT INTO ${protectedSets}(id) SELECT id FROM unnest($1::uuid[]) source(id)`,[batch]);batch=[];};
        // This is the bounded live cache/request ownership registry, never the
        // cohort's pinned members. Send at most 128 identifiers per statement.
        for(const entry of this.#entries.values())if(entry.references){batch.push(entry.id);if(batch.length===128)await write();}await write();
        await db.client.query(`DELETE FROM ${this.pins} WHERE scope_id=$1`,[scopeId]);
        await db.client.query(`DELETE FROM ${this.sets} source WHERE EXISTS(SELECT 1 FROM ${candidates} candidate WHERE candidate.set_id=source.id)
          AND NOT EXISTS(SELECT 1 FROM ${this.pins} pins WHERE pins.set_id=source.id) AND NOT EXISTS(SELECT 1 FROM ${protectedSets} active WHERE active.id=source.id)`);
      }catch(error){errors.push(error);}
      try{await db.client.query(`DROP TABLE IF EXISTS ${candidates},${protectedSets}`);}
      catch(error){errors.push(error);discardSession(db, error);}
      if(errors.length)throw linkOperationFailure(errors,'The linked state scope could not be released.');
    });
  }
  async createWriter({ session, parentId }: Omit<RelationOptions, 'plan'>): Promise<LinkedWriter> {
    if (!sessionValid(session)) throw new TypeError('A member importer requires its current checked-out session.');
    const releaseLease = this.#lease();
    const temporary = q('mm_link_input_' + randomUUID().replaceAll('-', ''));
    try { await session.client.query(`CREATE TEMP TABLE ${temporary} ("Ordinal" bigint PRIMARY KEY, "ItemId" bytea,
      "Type" integer NOT NULL, "Path" bytea, "LibraryItemId" bytea)`); }
    catch (error) { releaseLease(); throw error; }
    let ordinal = 0n, closed = false, result: NativeLinkSequence | undefined, finishing: Promise<NativeLinkSequence> | undefined;
    let closing: Promise<void> | undefined, aborting: Promise<void> | undefined;
    let appending = Promise.resolve();
    const buffer: BufferedLink[] = [];
    const flush = async () => {
      if (!buffer.length) return;
      const values: (bigint | Buffer | number | null)[] = [];
      const tuples = buffer.map(row => '(' + [row.Ordinal, encode(row.ItemId), row.Type, encode(row.Path), encode(row.LibraryItemId)]
        .map(value => { values.push(value); return '$' + values.length; }).join(',') + ')');
      await session.client.query({ text: `INSERT INTO ${temporary}(${fields}) VALUES ${tuples.join(',')}`, values }); buffer.length = 0;
    };
    const dispose = () => closing ??= (async () => {
      try { await session.client.query(`DROP TABLE ${temporary}`); }
      catch (error) {
        const errors: unknown[] = [error];
        // finish still owns its published relation until this cleanup succeeds.
        // Release it while the connection remains usable, then retire the
        // connection so an undropped TEMP table cannot enter the pool again.
        try { if (result !== undefined) await this.release(result, { session }); }
        catch (cleanup) { errors.push(cleanup); }
        finally { discardSession(session, error); }
        throw linkOperationFailure(errors, 'The member importer failed to close.');
      } finally { releaseLease(); }
    })();
    const abort = () => {
      closed = true;
      // A finish already owns publication. Join it before cleanup so abort
      // cannot DROP the source table under its admitted INSERT or snapshot.
      return aborting ??= Promise.resolve().then(async () => {
        await Promise.allSettled([finishing ?? appending]);
        return dispose();
      });
    };
    return Object.freeze({
      append(link: InputLink) {
        if (closed) return Promise.reject(new Error('The member importer is closed.'));
        let row: BufferedLink;
        try {
          const type = typeof link.Type === 'number' ? link.Type : ['Manual','Shortcut','LocalAlternateVersion','LinkedAlternateVersion'].indexOf(link.Type ?? 'Manual');
          if (!Number.isInteger(type) || type < -2147483648 || type > 2147483647
            || typeof link.Type === 'string' && type < 0) throw new TypeError('A native integer linked child Type is required.');
          row = { ...link, Type: type, Ordinal: ++ordinal };
        } catch (error) { return Promise.reject(error); }
        appending = appending.then(async () => {
          buffer.push(row); if (buffer.length === pageSize) await flush();
        });
        void appending.catch(() => {});
        return appending;
      },
      get count() { return ordinal; }, abort,
      finish: () => {
        if (closed) return Promise.reject(new Error('The member importer is closed.'));
        closed = true;
        return finishing = this.#operationContext.run(this, async () => {
          const errors: unknown[] = [];
          try {
            await appending;
            await flush();
            result = ordinal === 0n ? EMPTY_NATIVE_LINKS
              : await this.createFromSnapshot({ session, parentId, plan: immutablePlan(`SELECT ${fields} FROM ${temporary} ORDER BY "Ordinal"`) });
          } catch (error) { errors.push(error); }
          try { await dispose(); } catch (error) { errors.push(error); }
          if (errors.length) throw linkOperationFailure(errors, 'The member import failed.');
          return result ?? EMPTY_NATIVE_LINKS;
        });
      },
    });
  }
  withSession<Result>(operation: (database: PostgresDatabase) => Work<Result>): Promise<Result> {
    this.#active();
    return this.#using(null, operation);
  }
  admitScope() {
    const releaseLease=this.#lease();let released=false;
    return Object.freeze({run:<Result>(operation: (session: PostgresDatabase) => Work<Result>)=>{
      if(released)throw new Error('The relation scope has been released.');
      return this.#operationContext.run(this,()=>this.#using(null,operation));
    },admit:<Result>(operation: () => Result)=>{
      if(released)throw new Error('The relation scope has been released.');
      if(typeof operation!=='function')throw new TypeError('An admitted relation callback is required.');
      return this.#operationContext.run(this,()=>this.relationDatabase.runDetached(operation));
    },release(){if(released)return;released=true;releaseLease();}});
  }
  async persist(session: WriteSession, item: FolderLinkItem, { reversePath = value => value, logger }: PersistOptions = {}) {
    if (!sessionValid(session) || !session.inTransaction) throw new TypeError('Folder link replacement belongs to the caller repository transaction.');
    if (!item.LinkedChildrenLoaded) return;
    this.plan(item.LinkedChildren); // Preserve the native null sentinel failure.
    const captured=item.LinkedChildren===EMPTY_NATIVE_LINKS?EMPTY_NATIVE_LINKS:this.retain(item.LinkedChildren);
    const source = this.plan(captured);
    const errors: unknown[] = [];
    try{
    const sql = nativeTextSql(session.schemaName), items = `${q(session.schemaName)}.${q('BaseItems')}`;
    const links = `${q(session.schemaName)}.${q('LinkedChildren')}`, order = `${q(session.controlSchema)}.item_order`;
    const requestedParent = encode(item.Id);
    const parent = (await session.client.query<{ Id: Buffer }>(`SELECT candidate."Id" FROM ${items} candidate
      WHERE ${sql.guidKey('candidate."Id"')} = ${sql.guidKey('$1::bytea')}
      ORDER BY (candidate."Id" = $1::bytea) DESC, candidate."Id" LIMIT 1`, [requestedParent])).rows[0];
    const parentId = parent?.Id ?? requestedParent;
    // A relation published after this caller's REPEATABLE READ began is not
    // visible through that transaction. Read its pinned revision on the live
    // relation pool and copy bounded raw pages into the caller's SQL work set.
    const readPage = (after: bigint) => this.#using(null, async database => (await database.client.query<RawLinkRow>({
      text:`SELECT * FROM (${source.text}) source WHERE "Ordinal">$${source.values.length+1} ORDER BY "Ordinal" LIMIT 128`,values:[...source.values,after]})).rows);
    let rows = await readPage(0n);
    // An actual empty raw revision has no path or resolution work. Its
    // replacement still belongs to the caller transaction and can roll back.
    if (!rows.length) {
      await session.client.query(`DELETE FROM ${links} WHERE "ParentId" = $1`, [parentId]);
      return;
    }
    const temporary = q('mm_link_save_' + randomUUID().replaceAll('-', ''));
    await session.client.query(`CREATE TEMP TABLE ${temporary}("Ordinal" bigint PRIMARY KEY,"ItemId" bytea,"Type" integer,"Path" bytea,"LibraryItemId" bytea,"OriginalPath" bytea) ON COMMIT DROP`);
    for (;;) {
      const values: (Numeric | Buffer | null)[] = [];
      const tuples=rows.map(row=>'('+[row.Ordinal,row.ItemId,row.Type,row.Path,row.LibraryItemId,row.Path].map(value=>{values.push(value);return'$'+values.length;}).join(',')+')');
      await session.client.query({text:`INSERT INTO ${temporary}("Ordinal","ItemId","Type","Path","LibraryItemId","OriginalPath") VALUES ${tuples.join(',')}`,values});
      rows = await readPage(BigInt(rows[rows.length - 1].Ordinal));
      if (!rows.length) break;
    }
    // Path reversal is a declared Node runtime operation. Visit one bounded
    // raw page at a time; SQL retains every member and resolution projection.
    for (let after = 0n; ; ) {
      const rows = (await session.client.query<Pick<RawLinkRow, 'Ordinal' | 'Path' | 'LibraryItemId'>>(
        `SELECT "Ordinal","Path","LibraryItemId" FROM ${temporary} WHERE "Ordinal">$1 ORDER BY "Ordinal" LIMIT 128`, [after])).rows;
      if (!rows.length) break;
      const ordinals: Numeric[] = [], reversedPaths: (Buffer | null)[] = [], normalizedLibraryIds: (Buffer | null)[] = [];
      for (const row of rows) {
        let libraryId: string | null = null;
        if (row.LibraryItemId != null) {
          const raw = decode(row.LibraryItemId);
          try { libraryId = nativeGuid(raw); } catch { libraryId = null; }
        }
        ordinals.push(row.Ordinal);
        reversedPaths.push(encode(row.Path == null ? null : reversePath(decodeNativeTextBytes(row.Path, 'runtime'))));
        normalizedLibraryIds.push(encode(libraryId));
      }
      await session.client.query(
        `UPDATE ${temporary} AS target
         SET "Path" = batch.path, "LibraryItemId" = batch.library_id
         FROM (SELECT * FROM unnest($1::bigint[], $2::bytea[], $3::bytea[]) AS t(ordinal, path, library_id)) AS batch
         WHERE target."Ordinal" = batch.ordinal`,
        [ordinals, reversedPaths, normalizedLibraryIds]
      );
      after = BigInt(rows[rows.length - 1].Ordinal);
    }
    const zero = '00000000000000000000000000000000';
    const resolvedGroups = `WITH resolved AS MATERIALIZED (
      SELECT source.*, COALESCE(cached."Id",by_path."Id",source."LibraryItemId",source."ItemId") AS child_id FROM ${temporary} source
      LEFT JOIN LATERAL (SELECT candidate."Id" FROM ${items} candidate WHERE ${sql.guidKey('candidate."Id"')}=${sql.guidKey('source."ItemId"')}
        AND ${sql.guidKey('source."ItemId"')}<>'${zero}' ORDER BY (candidate."Id"=source."ItemId") DESC, candidate."Id" LIMIT 1) cached ON TRUE
      LEFT JOIN LATERAL (SELECT candidate."Id" FROM ${items} candidate JOIN ${order} native_order ON native_order.item_id=candidate."Id"
        WHERE candidate."Path"=source."Path" AND octet_length(source."Path")>0 ORDER BY native_order.position LIMIT 1) by_path ON cached."Id" IS NULL
    ), groups AS MATERIALIZED (${item.Type === 'Playlist' ? `SELECT "Ordinal" AS first_ordinal,"Type",child_id,"OriginalPath" FROM resolved WHERE child_id IS NOT NULL AND ${sql.guidKey('child_id')}<>'${zero}'`
      : `SELECT first_ordinal,"Type",child_id,"OriginalPath" FROM (SELECT "Type",child_id,"OriginalPath",
        min("Ordinal") OVER(PARTITION BY ${sql.guidKey('child_id')}) AS first_ordinal,
        row_number() OVER(PARTITION BY ${sql.guidKey('child_id')} ORDER BY "Ordinal" DESC) AS last_position
        FROM resolved WHERE child_id IS NOT NULL AND ${sql.guidKey('child_id')}<>'${zero}') ranked WHERE last_position=1`})`;
    const selected = `${resolvedGroups} SELECT $1::bytea AS "ParentId",(row_number() OVER(ORDER BY first_ordinal)-1)::integer AS "SortOrder",
      child."Id" AS "ChildId","Type" AS "ChildType" FROM groups
      CROSS JOIN LATERAL (SELECT candidate."Id" FROM ${items} candidate
        WHERE ${sql.guidKey('candidate."Id"')}=${sql.guidKey('groups.child_id')}
        ORDER BY (candidate."Id"=groups.child_id) DESC, candidate."Id" LIMIT 1) child`;
    await session.client.query(`DELETE FROM ${links} WHERE "ParentId" = $1`, [parentId]);
    await session.client.query({ text: `INSERT INTO ${links}("ParentId","SortOrder","ChildId","ChildType") ${selected}`, values: [parentId] });
    // Missing links are skipped by SQL. Keep warning projections paged rather
    // than reconstructing the entire failed member sequence in Node.
    if (logger?.warn) {
      for (let after = 0n; ; ) {
        const rows = (await session.client.query<{ first_ordinal: Numeric; child_id: Buffer | null; OriginalPath: Buffer | null }>(
          `${resolvedGroups} SELECT first_ordinal,child_id,"OriginalPath" FROM groups
          WHERE first_ordinal>$1 AND NOT EXISTS(SELECT 1 FROM ${items} candidate
          WHERE ${sql.guidKey('candidate."Id"')}=${sql.guidKey('groups.child_id')}) ORDER BY first_ordinal LIMIT 128`, [after])).rows;
        if (!rows.length) break;
        for (const row of rows) logger.warn('Skipping LinkedChild for parent {ParentName} ({ParentId}): child item {ChildId} (path {ChildPath}) does not exist in database',
          item.Name, item.Id, decode(row.child_id), decode(row.OriginalPath) ?? 'unknown');
        after = BigInt(rows[rows.length - 1].first_ordinal);
      }
    }
    }catch(error){errors.push(error);}
    finally{
      try{await this.release(captured);}catch(error){errors.push(error);}
      if(errors.length)throw linkOperationFailure(errors,'Linked-child persistence failed to close.');
    }
  }
  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    this.#closePromise = (async () => {
      const failures: unknown[] = [];
      // The graph owns a persistent scope. Drain it before waiting for every
      // scope lease, while its already-admitted views can still finish work.
      try { await this.#operationContext.run(this, () => this.resourceGraph?.close()); } catch (error) { failures.push(error); }
      // Runtime has already stopped new requests/cache owners. Retained event
      // and importer owners can still finish/release; do not drop their rows.
      while (this.#operations.size || [...this.#entries.values()].some(entry => entry.references !== 0)) {
        await new Promise<void>(resolve => this.#drainWaiters.add(resolve));
      }
      try { await this.flushOwnedReleases(); } catch (error) { failures.push(error); }
      if (this.#initialized) await this.#operationContext.run(this, async () => {
        try { await this.flushReleases(); } catch (error) { failures.push(error); }
        // Explicit cleanup may have entered while the internal flush awaited
        // SQL. Drain it, then withdraw admission before scheduling the DROP.
        while (this.#operations.size || [...this.#entries.values()].some(entry => entry.references !== 0)) {
          await new Promise<void>(resolve => this.#drainWaiters.add(resolve));
        }
        this.#closed = true;
        try {
          if (this.#leaseError) throw this.#leaseError;
          const lease = this.#schemaLease;
          if (!lease) throw new Error('The active SQL link runtime requires its schema lease.');
          await lease.query(`DROP SCHEMA ${q(this.schemaName)} CASCADE`);
          await this.#reapSchemas(lease);
        }
        catch (error) { failures.push(error); }
      });
      try { if (this.#ownDatabase) await this.relationDatabase.close(); } catch (error) { failures.push(error); }
      try { await this.#schemaLease?.end(); } catch (error) { failures.push(error); }
      this.#closed = true; this.#entries.clear();
      if (failures.length) throw new AggregateError(failures, 'SQL link runtime close failed.');
    })();
    return this.#closePromise;
  }
}
