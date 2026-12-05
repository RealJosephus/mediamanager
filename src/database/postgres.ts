import { postgresColumnType } from './native-text-sql.js';
import { isServerIdentity } from '../core/server-identity.js';
import { portableMountContractStateKey } from '../storage/portable-mount-contract.js';
import { nativeTextFunctionStatements, nativeTextFunctionsSha256, assertNativeTextFunctionDefinitions } from './native-text-functions.js';
import pg from 'pg';
import type { ClientConfig, CustomTypesConfig, PoolConfig } from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { addAbortListener } from 'node:events';
import { failureProperty, operationFailure, withCleanup } from '../core/operation-failure.js';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeModel, postgresStorageModel, quoteIdentifier as q, tableDefinition, columnDefinition, createTableSql, createIndexSql, dependencyOrder } from './model.js';
import type { NativeColumn } from './model.js';
import { parseNativeEnvelope, serializeNativeEnvelope } from './native-envelope.js';
import { encodeValue, decodeValue, encodeValueSet } from './values.js';
import type { PostgresParameter } from './values.js';
import type { NativeTextConsumer } from './native-text.js';
import type { DomainBackgroundJob, DomainConnection, DomainConnectionPool, DomainWriteOptions } from './domain-store.js';
import type {
  PostgresClient, PostgresDynamicTable, PostgresExchangeRow, PostgresPhysicalClient, PostgresPool, PostgresQuery,
  PostgresQueryArguments, PostgresQueryConfig, PostgresResult, PostgresRow, PostgresRowsOptions,
  PostgresRuntimeColumn, PostgresRuntimeTable, PostgresRuntimeTables, PostgresValueLists
} from './postgres-contracts.js';
import { postgresRelationOrderStatements, nativeMapOrderTables, nativeMapOrderVersionKey, nativeMapOrderReceiptKey, seedLegacyMapOrder,
  scanNativeRelationRows, verifyPostgresRelationOrder } from './native-relation-order.js';
import type { NativeRelationPage, NativeRelationScanOptions } from './native-relation-order.js';
import {
  createPostgresRuntimeFunctionSql,
  createPostgresRuntimeIndexSql,
  postgresRuntimeFunctions,
  postgresRuntimeIndexes,
  postgresRuntimeSchemaFingerprint,
  postgresRuntimeSchemaFingerprintKey,
  withoutPostgresRuntimeIndexes,
} from './postgres-runtime-schema.js';

// Explicit parsers avoid the pg driver's Date conversion and process-global type overrides.
const types: CustomTypesConfig = {
  getTypeParser(oid, format) { return oid === 20 ? (value: string) => BigInt(value) : pg.types.getTypeParser(oid, format); }
};
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const textHash = (value: string) => createHash('sha256').update(value).digest('hex');
const decodeRow = (row: PostgresRow, columns: readonly NativeColumn[], consumer: NativeTextConsumer = 'runtime'): PostgresRow => {
  const decoded: PostgresRow = {};
  for (const column of columns) decoded[column.name] = decodeValue(column, row[column.name], 'postgres', consumer);
  return decoded;
};
export function postgresIdentifier(value: string) { return Buffer.byteLength(value) <= 63 ? value : `${value.slice(0, 46)}_${hash(value).slice(0, 16)}`; }
const shortenDdl = (sql: string) => sql.replace(/(?:CONSTRAINT|INDEX) "([^"]+)"/g,
  (match, name: string) => match.replace(q(name), q(postgresIdentifier(name))));
const modelHash = hash({ model: postgresStorageModel, nativeTextFunctionsSha256 });
const sha256Pattern = /^[a-f0-9]{64}$/u;
const transactionControlStatementPattern = /^(?:BEGIN\b|START\s+TRANSACTION\b|COMMIT\b|END\b|ROLLBACK\b|ABORT\b|SAVEPOINT\b|RELEASE(?:\s+SAVEPOINT)?\b|PREPARE\s+TRANSACTION\b|SET\s+(?:LOCAL\s+)?TRANSACTION\b|SET\s+SESSION\s+CHARACTERISTICS\s+AS\s+TRANSACTION\b)/iu;

// node-postgres can execute multiple statements in one query string. Inspect
// each top-level statement while ignoring comments and quoted bodies; a plain
// word search would mistake CASE ... END and function bodies for COMMIT aliases.
function hasTransactionControlWithStringMode(sql: string, backslashEscapes: boolean) {
  const statements = [''];
  let blockDepth = 0;
  for (let position = 0; position < sql.length;) {
    const current = sql[position], next = sql[position + 1];
    if (blockDepth > 0) {
      if (current === '/' && next === '*') { blockDepth++; position += 2; }
      else if (current === '*' && next === '/') { blockDepth--; position += 2; }
      else position++;
      continue;
    }
    if (current === '-' && next === '-') {
      position += 2;
      while (position < sql.length && sql[position] !== '\r' && sql[position] !== '\n') position++;
      statements[statements.length - 1] += ' ';
      continue;
    }
    if (current === '/' && next === '*') {
      statements[statements.length - 1] += ' ';
      blockDepth = 1;
      position += 2;
      continue;
    }
    if (current === "'") {
      position++;
      while (position < sql.length) {
        if (backslashEscapes && sql[position] === '\\') { position += 2; continue; }
        if (sql[position] !== "'") { position++; continue; }
        if (sql[position + 1] === "'") { position += 2; continue; }
        position++;
        break;
      }
      statements[statements.length - 1] += ' ';
      continue;
    }
    if (current === '"') {
      position++;
      while (position < sql.length) {
        if (sql[position] !== '"') { position++; continue; }
        if (sql[position + 1] === '"') { position += 2; continue; }
        position++;
        break;
      }
      statements[statements.length - 1] += ' ';
      continue;
    }
    if (current === '$') {
      // PostgreSQL treats a dollar-quote tag immediately following an
      // unquoted identifier as part of that identifier, not as a string
      // delimiter. Mirroring that boundary prevents an identifier such as
      // x$tag$ from hiding a later top-level statement from this scanner.
      const precededByIdentifier = position > 0 && /[A-Za-z0-9_$\u0080-\uFFFF]/u.test(sql[position - 1]);
      const tag = precededByIdentifier ? undefined
        : /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(sql.slice(position))?.[0];
      if (tag) {
        const end = sql.indexOf(tag, position + tag.length);
        position = end < 0 ? sql.length : end + tag.length;
        statements[statements.length - 1] += ' ';
        continue;
      }
    }
    if (current === ';') statements.push('');
    else statements[statements.length - 1] += current;
    position++;
  }
  return statements.some(statement => transactionControlStatementPattern.test(statement.trimStart()));
}
function hasTransactionControl(sql: string) {
  // standard_conforming_strings is a session setting and may be supplied by a
  // connection URL. Scan both PostgreSQL interpretations so a backslash just
  // before a quote cannot hide a following top-level COMMIT from this pooled
  // root boundary. A conservative false positive is preferable to allowing
  // transaction control to escape database.transaction().
  return hasTransactionControlWithStringMode(sql, false)
    || hasTransactionControlWithStringMode(sql, true);
}
const queryText = (query: string | PostgresQueryConfig) => typeof query === 'string' ? query : query?.text ?? '';
const closedClientMessage = 'Client was closed and is not queryable';
interface SchemaCreation {
  id: string;
  applicationOid: string | null;
  controlOid: string | null;
}
interface LibraryStatement {
  pool: PostgresPool;
  text: string;
  name: string;
}
const schemaCreationOwners = new WeakMap<PostgresDatabase, SchemaCreation>();
const libraryStatementDefinitions = new WeakMap<PostgresPool, Map<string, LibraryStatement>>();
const admittedLibraryQueries = new WeakMap<PostgresQueryConfig, LibraryStatement>();
const libraryStatementLimit = 128;
const libraryStatementByteLimit = 64 * 1024;

async function dispatchCancellableQuery<Row extends object>(client: PostgresPhysicalClient, args: PostgresQueryArguments,
  signal: AbortSignal, session: PostgresDatabase | null | undefined, options: ClientConfig): Promise<PostgresResult<Row>> {
  signal.throwIfAborted();
  let pending = true;
  const abort: { cancellation?: Promise<void>; failure?: unknown } = {};
  const listener = addAbortListener(signal, () => {
    // Use a separate connection even if the operation pool is full. Leave the
    // owner checked out until the cancellation and statement have both ended.
    const control = new pg.Client({ ...options, connectionTimeoutMillis: options.connectionTimeoutMillis || 10_000,
      query_timeout: 10_000 });
    let transportError: Error | undefined;
    control.on('error', error => { transportError ??= error; });
    abort.cancellation = withCleanup(async () => {
      await control.connect();
      if (!pending) return;
      const { rows } = await control.query<{ cancelled: boolean }>('SELECT pg_catalog.pg_cancel_backend($1) AS cancelled', [client.processID]);
      if (!rows[0]?.cancelled && pending) throw new Error('PostgreSQL did not signal the cancelled query.');
    }, [() => control.end()], 'PostgreSQL query cancellation cleanup failed.').then(() => {
      if (transportError) throw transportError;
    }).catch(async error => {
      abort.failure = error;
      if (pending) {
        if (session == null) throw new TypeError(`Cannot read properties of ${session} (reading 'discardConnection')`);
        session.discardConnection(error);
        try { await client.end(); }
        catch (disconnectError) { abort.failure = operationFailure([error, disconnectError], 'PostgreSQL query disconnect failed.'); }
      }
    });
  });
  let queryError: unknown, queryFailed = false;
  try {
    const result = await client.query<Row, unknown[]>(...args);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (failureProperty(error, 'code') === '57014' && signal.aborted) {
      queryError = signal.reason;
    } else {
      queryError = error;
    }
    queryFailed = true;
    throw queryError;
  } finally {
    pending = false;
    listener[Symbol.dispose]();
    if (abort.cancellation) await abort.cancellation;
    if (abort.failure) {
      const primary = queryFailed ? queryError : signal.reason;
      throw operationFailure([primary, abort.failure], 'PostgreSQL query cancellation failed.');
    }
  }
}

/** Reuse definitions of stable, schema-qualified library queries. The facade
 * and its hooks receive the original object; only the final physical dispatch
 * receives a name. Every call still binds its current complete parameter list. */
export async function queryPostgresLibraryStatement<Row extends object = PostgresRow>(
  database: Pick<PostgresDatabase, 'pool' | 'schemaName' | 'client'>, query: PostgresQueryConfig): Promise<PostgresResult<Row>> {
  const pool = database.pool;
  const fields = Reflect.ownKeys(query);
  const text: unknown = Object.getOwnPropertyDescriptor(query, 'text')?.value;
  const values: unknown = Object.getOwnPropertyDescriptor(query, 'values')?.value;
  if (!pool || typeof pool !== 'object' || Object.getPrototypeOf(query) !== Object.prototype
    || fields.length !== 2 || !fields.includes('text') || !fields.includes('values')
    || typeof text !== 'string' || !Array.isArray(values)
    || Buffer.byteLength(text) > libraryStatementByteLimit) return database.client.query<Row>(query);
  let definitions = libraryStatementDefinitions.get(pool);
  if (!definitions) { definitions = new Map(); libraryStatementDefinitions.set(pool, definitions); }
  const key = JSON.stringify([database.schemaName, text]);
  let definition = definitions.get(key);
  if (!definition) {
    // Never evict/re-name entries: driver and server definitions live until
    // their physical connection closes. New shapes beyond this pool's bound
    // continue through the original unnamed dispatch.
    if (definitions.size >= libraryStatementLimit) return database.client.query<Row>(query);
    definition = { pool, text, name: 'mm_library_' + textHash(key).slice(0, 48) };
    definitions.set(key, definition);
  }
  admittedLibraryQueries.set(query, definition);
  try { return await database.client.query<Row>(query); }
  finally { admittedLibraryQueries.delete(query); }
}

function dispatchLibraryStatement<Row extends object>(root: PostgresDatabase, client: PostgresPhysicalClient,
  args: PostgresQueryArguments): Promise<PostgresResult<Row>> {
  const query = args[0];
  const definition = query && typeof query === 'object' ? admittedLibraryQueries.get(query) : undefined;
  if (args.length !== 1 || typeof query !== 'object' || query === null || !definition || definition.pool !== root.pool
    || Object.getPrototypeOf(query) !== Object.prototype) return client.query<Row, unknown[]>(...args);
  const fields = Reflect.ownKeys(query);
  const text: unknown = Object.getOwnPropertyDescriptor(query, 'text')?.value;
  const values: unknown = Object.getOwnPropertyDescriptor(query, 'values')?.value;
  // A hook may replace the text, add query options or forward a different
  // object. Those calls keep their ordinary dispatch and error behavior.
  if (fields.length !== 2 || !fields.includes('text') || !fields.includes('values')
    || text !== definition.text || !Array.isArray(values)) return client.query<Row, unknown[]>(...args);
  return client.query<Row, unknown[]>({ name: definition.name, text, values });
}

class PoolClientFacade implements PostgresClient {
  database: PostgresDatabase;
  dispatchQuery: PostgresQuery;

  constructor(database: PostgresDatabase) {
    this.database = database;
    this.dispatchQuery = <Row extends object>(...args: PostgresQueryArguments) => this.database.dispatchPooledQuery<Row>(...args);
  }
  get query() { return this.dispatchQuery; }
  set query(hook: PostgresQuery) {
    if (typeof hook !== 'function') throw new TypeError('PostgreSQL query hook must be a function');
    this.database.queryHook = hook === this.dispatchQuery ? null : hook;
  }
  get host() { return this.database.pool.options?.host ?? null; }
  get port() { return this.database.pool.options?.port ?? null; }
}

class OperationClientFacade implements PostgresClient {
  database: PostgresDatabase;
  physicalClient: PostgresPhysicalClient;
  session: PostgresDatabase | null;
  queryOverride: PostgresQuery | null;
  discardedError: Error | null;
  dispatchQuery: PostgresQuery;

  constructor(database: PostgresDatabase, client: PostgresPhysicalClient) {
    this.database = database;
    this.physicalClient = client;
    this.session = null;
    this.queryOverride = null;
    this.discardedError = null;
    this.dispatchQuery = <Row extends object>(...args: PostgresQueryArguments) => {
      if (this.discardedError) return Promise.reject(this.discardedError);
      return this.database.dispatchOperationQuery<Row>(this.physicalClient, this.session, ...args);
    };
  }
  get query() { return this.queryOverride ?? this.dispatchQuery; }
  set query(query: PostgresQuery) {
    if (typeof query !== 'function') throw new TypeError('PostgreSQL session query must be a function');
    this.queryOverride = query === this.dispatchQuery ? null : query;
  }
  get id() { return this.physicalClient.id; }
  get host() { return this.physicalClient.host ?? null; }
  get port() { return this.physicalClient.port ?? null; }
}

function isRecord(value: unknown): value is PostgresRow {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export interface InstanceBinding {
  serverId: string;
  originIdentityDigest: string;
}

export function canonicalInstanceBinding(value: unknown): InstanceBinding {
  if (!isRecord(value)) {
    throw new TypeError('Instance binding must be a plain object');
  }
  const keys = Object.keys(value).sort();
  if (keys.join(',') !== 'originIdentityDigest,serverId') {
    throw new TypeError('Instance binding must contain exactly serverId and originIdentityDigest');
  }
  if (!isServerIdentity(value.serverId)) {
    throw new TypeError('Instance binding serverId must be a valid native server identity');
  }
  if (typeof value.originIdentityDigest !== 'string' || !/^[0-9a-f]{64}$/.test(value.originIdentityDigest)) {
    throw new TypeError('Instance binding originIdentityDigest must be 64 lowercase hexadecimal characters');
  }
  return {
    serverId: value.serverId,
    originIdentityDigest: value.originIdentityDigest
  };
}

export interface TransferReceipt {
  sourceTables: { name: string; rows: number; sha256: string }[];
  nativeEnvelopeSha256: string;
  portableMountContractSha256: string | null;
  instanceBinding: InstanceBinding | null;
  sourceIdentitySha256: string;
  targetIdentitySha256: string;
}

function receiptDigest(receipt: PostgresRow, key: 'nativeEnvelopeSha256' | 'sourceIdentitySha256' | 'targetIdentitySha256') {
  const digest = receipt[key];
  if (typeof digest !== 'string' || !sha256Pattern.test(digest)) {
    throw new TypeError(`Transfer receipt ${key} must be a SHA-256 digest`);
  }
  return digest;
}

export function canonicalTransferReceipt(value: unknown): TransferReceipt {
  if (!isRecord(value)) {
    throw new TypeError('Transfer receipt must be a plain object');
  }
  const keys = Object.keys(value).sort();
  if (keys.join(',') !== 'instanceBinding,nativeEnvelopeSha256,portableMountContractSha256,sourceIdentitySha256,sourceTables,targetIdentitySha256') {
    throw new TypeError('Transfer receipt has invalid fields');
  }
  const nativeEnvelopeSha256 = receiptDigest(value, 'nativeEnvelopeSha256');
  const sourceIdentitySha256 = receiptDigest(value, 'sourceIdentitySha256');
  const targetIdentitySha256 = receiptDigest(value, 'targetIdentitySha256');
  if (value.portableMountContractSha256 !== null
    && (typeof value.portableMountContractSha256 !== 'string'
      || !sha256Pattern.test(value.portableMountContractSha256))) {
    throw new TypeError('Transfer receipt portableMountContractSha256 must be null or a SHA-256 digest');
  }
  if (!Array.isArray(value.sourceTables) || value.sourceTables.length !== nativeModel.tables.length) {
    throw new TypeError('Transfer receipt must contain every source table digest');
  }
  const sourceTables = value.sourceTables.map((table: unknown, index: number) => {
    if (!isRecord(table)
      || Object.keys(table).sort().join(',') !== 'name,rows,sha256'
      || table.name !== nativeModel.tables[index].name
      || typeof table.rows !== 'number' || !Number.isSafeInteger(table.rows) || table.rows < 0
      || typeof table.sha256 !== 'string' || !sha256Pattern.test(table.sha256)) {
      throw new TypeError('Transfer receipt contains an invalid source table digest');
    }
    return { name: table.name, rows: table.rows, sha256: table.sha256 };
  });
  const instanceBinding = value.instanceBinding === null ? null : canonicalInstanceBinding(value.instanceBinding);
  return {
    sourceTables,
    nativeEnvelopeSha256,
    portableMountContractSha256: value.portableMountContractSha256,
    instanceBinding,
    sourceIdentitySha256,
    targetIdentitySha256
  };
}

export function postgresPoolOptions(pool: Pick<PostgresPool, 'options'>): PoolConfig {
  const options = { ...pool.options };
  // pg keeps explicit passwords on its options as non-enumerable values.
  if (Object.hasOwn(pool.options, 'password')) options.password = pool.options.password;
  return options;
}

type ConnectionOperation<Result> = (database: PostgresDatabase) => Result | PromiseLike<Result>;
type PoolFactory = (options: PoolConfig) => PostgresPool;
interface BorrowedClient {
  onError: (error: Error) => void;
  error?: Error;
  session?: PostgresDatabase;
}

interface DatabaseOptions {
  client?: PostgresClient;
  root?: PostgresDatabase;
  createChildPool?: PoolFactory;
}

interface DatabaseOpenOptions {
  connectionString?: string;
  schema: string;
  create?: boolean;
  creationId?: string;
  max?: number;
  connectionTimeoutMillis?: number;
  idleTimeoutMillis?: number;
  runtimeSchemaLockTimeoutMillis?: number;
  deferRuntimeSchemaInitialization?: boolean;
}

type RootResource = 'operationContext' | 'queryHookContext' | 'connectionEndsByClient' | 'connectionEnds';
function rootResource<Resource extends RootResource>(
  database: PostgresDatabase, name: Resource): NonNullable<PostgresDatabase[Resource]> {
  const resource = database[name];
  if (resource == null) throw new Error(`The PostgreSQL pool does not own ${name}.`);
  return resource;
}

type SchemaSnapshot = Record<
  'namespaces' | 'defaultPrivileges' | 'columns' | 'constraints' | 'indices' | 'indexState' | 'relations' | 'rules'
  | 'inheritance' | 'sequences' | 'sequenceOwnership' | 'rowSecurity' | 'policies' | 'triggers' | 'types'
  | 'typeConstraints' | 'enumLabels' | 'schemaObjects' | 'functions', PostgresRow[]>;

type ConsumerOptions = { consumer?: NativeTextConsumer };
type RuntimeConsumerOptions = { consumer?: 'runtime' };
type ExchangeConsumerOptions = { consumer: 'exchange' };
type RelationOptions = Omit<NativeRelationScanOptions, 'consumer'>;
type NativeSequence = { name: string; seq: bigint };

function changedRows(count: number | null): bigint {
  if (count === null) throw new TypeError('Cannot convert null to a BigInt');
  return BigInt(count);
}

export class PostgresDatabase implements DomainConnection<PostgresDatabase>, DomainConnectionPool<PostgresDatabase> {
  #expectedCreationId: string | undefined;
  #childPool: PostgresPool | undefined;
  #createChildPool: PoolFactory | undefined;
  #backgroundPools = new Map<DomainBackgroundJob, PostgresPool>();
  #queryTails = new WeakMap<PostgresPhysicalClient, { barrier: boolean; result: Promise<void> }>();
  #activePlainQueries = new WeakMap<PostgresPhysicalClient, Set<Promise<void>>>();
  #borrowedClients = new WeakMap<PostgresPhysicalClient, BorrowedClient>();

  pool: PostgresPool;
  schemaName: string;
  controlSchema: string;
  dialect: 'postgres';
  inTransaction: boolean;
  connectionSession: boolean;
  connectionActive: boolean;
  connectionReleaseError: Error | null;
  root: PostgresDatabase;
  client: PostgresClient;

  declare operationContext?: AsyncLocalStorage<PostgresDatabase>;
  declare queryHookContext?: AsyncLocalStorage<boolean>;
  declare queryHook?: PostgresQuery | null;
  declare closed?: boolean;
  declare closePromise?: Promise<void> | null;
  declare connectionEnds?: Set<Promise<void>>;
  declare connectionEndsByClient?: WeakMap<PostgresPhysicalClient, Promise<void>>;

  constructor(pool: PostgresPool, schema: string, { client, root, createChildPool = options => new pg.Pool(options) }: DatabaseOptions = {}) {
    this.pool = pool;
    this.schemaName = schema;
    this.controlSchema = `${schema}__mm`;
    this.dialect = 'postgres';
    this.inTransaction = false;
    this.connectionSession = Boolean(client);
    this.connectionActive = Boolean(client);
    this.connectionReleaseError = null;
    this.root = root ?? this;
    this.client = client ?? new PoolClientFacade(this);
    if (!client) {
      this.#createChildPool = createChildPool;
      this.operationContext = new AsyncLocalStorage();
      this.queryHookContext = new AsyncLocalStorage();
      this.queryHook = null;
      this.closed = false;
      this.closePromise = null;
      this.connectionEnds = new Set();
      this.connectionEndsByClient = new WeakMap();
      this.#observePool(pool);
    }
  }

  #observePool(pool: PostgresPool) {
    const connections = rootResource(this, 'connectionEndsByClient');
    const endings = rootResource(this, 'connectionEnds');
    const track = (client: PostgresPhysicalClient) => {
      if (connections.has(client)) return;
      const ended = Promise.withResolvers<void>();
      connections.set(client, ended.promise);
      endings.add(ended.promise);
      client.once('end', () => { endings.delete(ended.promise); ended.resolve(); });
    };
    // Acquire also observes an existing client when this owner borrows it.
    pool.on?.('connect', track);
    pool.on?.('acquire', client => { track(client); this.#borrowClient(client); });
    pool.on?.('release', (_error, client) => {
      const owner = this.#borrowedClients.get(client);
      if (owner) this.#stopBorrowingClient(client, owner);
    });
    // pg has already removed the idle client when it reports this error.
    pool.on?.('error', error => process.emitWarning('An idle PostgreSQL connection was discarded.', {
      code: 'MEDIAMANAGER_POSTGRES_IDLE_CONNECTION', detail: error.message
    }));
  }

  #borrowClient(client: PostgresPhysicalClient): BorrowedClient {
    let owner = this.#borrowedClients.get(client);
    if (!owner) {
      const borrowed: BorrowedClient = { onError: error => {
        borrowed.error ??= error;
        borrowed.session?.discardConnection(error);
      } };
      client.on?.('error', borrowed.onError);
      this.#borrowedClients.set(client, borrowed);
      owner = borrowed;
    }
    return owner;
  }

  #stopBorrowingClient(client: PostgresPhysicalClient, owner: BorrowedClient) {
    client.removeListener?.('error', owner.onError);
    if (this.#borrowedClients.get(client) === owner) this.#borrowedClients.delete(client);
  }

  static async open({
    connectionString,
    schema,
    create = false,
    creationId,
    max = 10,
    connectionTimeoutMillis = 10_000,
    idleTimeoutMillis = 30_000,
    runtimeSchemaLockTimeoutMillis = 30_000,
    deferRuntimeSchemaInitialization = false
  }: DatabaseOpenOptions): Promise<PostgresDatabase> {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(schema ?? '')) throw new Error('An explicit schema of at most 40 ASCII characters is required');
    if (creationId !== undefined && (typeof creationId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(creationId)))
      throw new TypeError('A schema creation ID must be a UUIDv4');
    if (!Number.isSafeInteger(max) || max < 1) throw new TypeError('max must be a positive integer');
    for (const [name, value] of Object.entries({ connectionTimeoutMillis, idleTimeoutMillis })) {
      if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${name} must be a non-negative integer`);
    }
    if (!Number.isSafeInteger(runtimeSchemaLockTimeoutMillis) || runtimeSchemaLockTimeoutMillis < 1) {
      throw new TypeError('runtimeSchemaLockTimeoutMillis must be a positive integer');
    }
    if (typeof deferRuntimeSchemaInitialization !== 'boolean') {
      throw new TypeError('deferRuntimeSchemaInitialization must be a boolean');
    }
    const pool = new pg.Pool({ connectionString, types, max, connectionTimeoutMillis, idleTimeoutMillis });
    const database = new PostgresDatabase(pool, schema);
    database.#expectedCreationId = creationId;
    try {
      if (create) {
        const owner = await database.initialize(creationId);
        schemaCreationOwners.set(database, owner);
      } else if (creationId !== undefined) {
        await database.assertTransferTargetOwnership();
      }
      if (!create) await database.ensureNativeMapOrder(runtimeSchemaLockTimeoutMillis);
      await database.preflight();
      if (!deferRuntimeSchemaInitialization) {
        await database.#initializeRuntimeSchema({ lockTimeoutMs: runtimeSchemaLockTimeoutMillis, refreshStatistics: false });
      }
      return database;
    } catch (error) {
      const cleanupErrors: unknown[] = [];
      if (schemaCreationOwners.has(database)) {
        try { await database.dropSchemasCreatedByThisOpen(); }
        catch (cleanupError) { cleanupErrors.push(cleanupError); }
      }
      try { await database.close(); }
      catch (cleanupError) { cleanupErrors.push(cleanupError); }
      if (cleanupErrors.length) {
        throw new AggregateError([error, ...cleanupErrors],
          'PostgreSQL open failed and its newly created schemas could not be cleaned up completely', { cause: error });
      }
      throw error;
    }
  }

  /** Drop only schemas atomically created by this object's successful create-open. */
  async dropSchemasCreatedByThisOpen() {
    if (this.connectionSession) throw new Error('A PostgreSQL operation session does not own schemas');
    const owner = schemaCreationOwners.get(this);
    if (!owner) {
      throw new Error('PostgreSQL schemas are not owned by this database open');
    }
    await this.withConnection(async database => {
      await database.client.query('BEGIN');
      let committing = false;
      try {
        // Move both names inside this transaction. A concurrent rename/replacement
        // can only make us reject and roll back, or operate on a different name.
        const application = 'mm_cleanup_' + randomUUID().replaceAll('-', '');
        const control = application + '__mm';
        await database.client.query(`ALTER SCHEMA ${q(this.schemaName)} RENAME TO ${q(application)}`);
        await database.client.query(`ALTER SCHEMA ${q(this.controlSchema)} RENAME TO ${q(control)}`);
        const current = await database.#schemaCreation(owner.id, application, control);
        if (owner.applicationOid !== current.applicationOid || owner.controlOid !== current.controlOid
          || !await database.#hasSchemaCreation(current, control)) {
          throw new Error('PostgreSQL schema ownership changed before cleanup');
        }
        await database.client.query(`DROP SCHEMA ${q(application)}, ${q(control)} CASCADE`);
        committing = true;
        const result = await database.client.query('COMMIT');
        if (result?.command !== undefined && result.command !== 'COMMIT') {
          throw new Error(`PostgreSQL schema cleanup commit ended with ${result.command}`);
        }
      } catch (error) {
        if (committing) {
          database.discardConnection(error);
          throw error;
        }
        try { await database.client.query('ROLLBACK'); }
        catch (rollbackError) {
          database.discardConnection(rollbackError);
          throw new AggregateError([error, rollbackError],
            'PostgreSQL schema cleanup and rollback both failed', { cause: error });
        }
        throw error;
      }
    });
    schemaCreationOwners.delete(this);
  }

  operationSession(client: PostgresPhysicalClient): PostgresDatabase {
    const sessionClient = new OperationClientFacade(this.root, client);
    const session = new PostgresDatabase(this.pool, this.schemaName, { client: sessionClient, root: this.root });
    sessionClient.session = session;
    const rootMembers: Record<string, unknown> = Object(this.root);
    const sessionMembers: Record<string, unknown> = Object(session);
    for (const name of Object.getOwnPropertyNames(this.root)) {
      if (name === 'constructor' || typeof rootMembers[name] !== 'function' || typeof sessionMembers[name] !== 'function') continue;
      sessionMembers[name] = (...args: unknown[]): unknown => {
        if (typeof rootMembers[name] !== 'function') throw new TypeError('The overridden PostgreSQL method is not callable.');
        return rootMembers[name](...args);
      };
    }
    return session;
  }

  discardConnection(error: unknown) {
    if (!this.connectionSession) throw new Error('Only a PostgreSQL operation session can discard its connection');
    this.connectionReleaseError ??= error instanceof Error ? error
      : new Error('PostgreSQL operation connection cleanup failed', { cause: error });
    this.client.discardedError ??= new Error('PostgreSQL operation connection was discarded', {
      cause: this.connectionReleaseError,
    });
  }

  dispatchPooledQuery<Row extends object = PostgresRow>(...args: PostgresQueryArguments): Promise<PostgresResult<Row>> {
    const root = this.root;
    const hook = root.queryHook;
    const hookContext = rootResource(root, 'queryHookContext');
    if (hookContext.getStore()) {
      const activeSession = rootResource(root, 'operationContext').getStore();
      if (activeSession?.connectionActive) return activeSession.client.query<Row>(...args);
      return root.pooledQuery<Row>(...args);
    }
    if (!hook) return root.pooledQuery<Row>(...args);
    const invoke = hook<Row>;
    return hookContext.run(true, () => invoke.call(root.client, ...args));
  }

  dispatchOperationQuery<Row extends object = PostgresRow>(client: PostgresPhysicalClient,
    session: PostgresDatabase | null, ...args: PostgresQueryArguments): Promise<PostgresResult<Row>> {
    const root = this.root;
    const hook = root.queryHook;
    if (!hook || rootResource(root, 'queryHookContext').getStore()) return root.#dispatchPhysicalQuery<Row>(client, session, args);
    const query = hook<Row>;
    const invoke = () => rootResource(root, 'queryHookContext').run(true, () => query.call(root.client, ...args));
    const context = rootResource(root, 'operationContext');
    return session && !context.getStore() ? context.run(session, invoke) : invoke();
  }

  #dispatchPhysicalQuery<Row extends object>(client: PostgresPhysicalClient, boundSession: PostgresDatabase | null,
    args: PostgresQueryArguments): Promise<PostgresResult<Row>> {
    const previous = this.#queryTails.get(client);
    const signal = args.length === 1 && typeof args[0] !== 'string' ? args[0]?.signal : undefined;
    const session = boundSession ?? rootResource(this, 'operationContext').getStore();
    const execute = () => {
      if (session?.client.discardedError) return Promise.reject(session.client.discardedError);
      return signal ? dispatchCancellableQuery<Row>(client, args, signal, session, postgresPoolOptions(this.pool))
        : dispatchLibraryStatement<Row>(this, client, args);
    };
    // The driver can queue ordinary queries on a session. Keep them behind a
    // cancellable statement until its backend signal can no longer reach them,
    // and drain all in-flight plain queries before starting a cancellable one.
    const barrier = Boolean(signal || previous?.barrier);
    const activePlain = this.#activePlainQueries.get(client);
    let waitFor: Promise<unknown> | null = previous && barrier ? previous.result : null;
    if (signal && activePlain?.size) {
      const pendingPlain = [...activePlain];
      waitFor = waitFor ? Promise.allSettled([waitFor, ...pendingPlain]) : Promise.allSettled(pendingPlain);
    }
    const result = waitFor ? waitFor.then(execute, execute) : execute();
    const settled = Promise.resolve(result).then(() => {}, () => {});
    if (!signal) {
      const active = activePlain ?? new Set<Promise<void>>();
      if (!activePlain) this.#activePlainQueries.set(client, active);
      active.add(settled);
      void settled.finally(() => {
        active.delete(settled);
        if (!active.size && this.#activePlainQueries.get(client) === active) this.#activePlainQueries.delete(client);
      });
    }
    const current = { barrier, result: settled };
    this.#queryTails.set(client, current);
    const clear = () => { if (this.#queryTails.get(client) === current) this.#queryTails.delete(client); };
    void settled.then(clear);
    return result;
  }

  async configureConnection(client: PostgresPhysicalClient) {
    await client.query(`SET search_path TO ${q(this.schemaName)}, pg_catalog`);
  }

  async withConnection<Result>(operation: ConnectionOperation<Result>): Promise<Result> {
    if (typeof operation !== 'function') throw new TypeError('A PostgreSQL connection operation is required');
    if (this.connectionSession) return operation(this);
    if (this.closed) throw new Error(closedClientMessage);
    const activeSession = rootResource(this, 'operationContext').getStore();
    if (activeSession?.connectionActive) return operation(activeSession);
    return this.#withPool(this.pool, operation);
  }

  async withChildConnection<Result>(operation: ConnectionOperation<Result>): Promise<Result> {
    if (this.connectionSession) throw new Error('A PostgreSQL operation session cannot own a child pool');
    if (this.closed) throw new Error(closedClientMessage);
    if (!this.#childPool) {
      const createPool = this.#createChildPool;
      if (!createPool) throw new Error('The PostgreSQL pool does not own its child-pool factory.');
      this.#childPool = createPool.call(this, postgresPoolOptions(this.pool));
      this.#observePool(this.#childPool);
    }
    return this.#withPool(this.#childPool, operation);
  }

  async withBackgroundConnection<Result>(operation: ConnectionOperation<Result>, job: DomainBackgroundJob): Promise<Result> {
    if (this.connectionSession) throw new Error('A PostgreSQL operation session cannot own a background pool');
    if (this.closed) throw new Error(closedClientMessage);
    if (!['guide', 'recording-retention', 'refresh-people', 'user-administration'].includes(job)) throw new TypeError('Unknown PostgreSQL background session owner');
    let pool = this.#backgroundPools.get(job);
    if (!pool) {
      pool = new pg.Pool({ ...postgresPoolOptions(this.pool), max: 1 });
      this.#backgroundPools.set(job, pool);
      this.#observePool(pool);
    }
    return this.#withPool(pool, operation);
  }

  async #withPool<Result>(pool: PostgresPool, operation: ConnectionOperation<Result>): Promise<Result> {
    const client = await pool.connect();
    const owner = this.#borrowClient(client);
    let setupError: unknown, setupFailed = false, operationError: unknown, operationFailed = false;
    let session: PostgresDatabase | undefined;
    try {
      try {
        if (this.closed) throw new Error(closedClientMessage);
        if (owner.error) throw owner.error;
        await this.configureConnection(client);
        if (owner.error) throw owner.error;
      } catch (error) { setupError = error; setupFailed = true; throw error; }
      session = owner.session = this.operationSession(client);
      try {
        const database = session;
        const result = await rootResource(this, 'operationContext').run(database, () => operation(database));
        if (owner.error) throw owner.error;
        return result;
      }
      finally { session.connectionActive = false; }
    } catch (error) { operationError = error; operationFailed = true; throw error; }
    finally {
      const releaseError = owner.error ?? (setupFailed ? setupError instanceof Error ? setupError
        : new Error('PostgreSQL operation connection setup failed', { cause: setupError }) : session?.connectionReleaseError);
      const cleanupErrors: unknown[] = [];
      if (releaseError) {
        // Pool release starts disposal but does not wait for the physical
        // connection to end. Finish this owner's disconnect before another
        // operation can observe its remaining temporary objects.
        try {
          await client.end();
          await rootResource(this.root, 'connectionEndsByClient').get(client);
        } catch (error) { cleanupErrors.push(error); }
        try { client.release(releaseError); } catch (error) { cleanupErrors.push(error); }
      } else {
        // A release rejection cannot replace the operation's original reason.
        // Its dispatch may already have returned the client; do not replay it.
        try { client.release(); } catch (error) { cleanupErrors.push(error); }
      }
      this.#stopBorrowingClient(client, owner);
      if (cleanupErrors.length) {
        if (operationFailed) {
          throw operationFailure([operationError, ...cleanupErrors], 'PostgreSQL operation and connection cleanup failed');
        }
        if (cleanupErrors.length === 1) throw cleanupErrors[0];
        throw new AggregateError(cleanupErrors, 'PostgreSQL connection cleanup failed', { cause: cleanupErrors[0] });
      }
    }
  }

  runDetached<Result>(operation: () => Result): Result { return rootResource(this.root, 'operationContext').exit(operation); }

  async pooledQuery<Row extends object = PostgresRow>(...args: PostgresQueryArguments): Promise<PostgresResult<Row>> {
    if (this.connectionSession) return this.client.query<Row>(...args);
    if (this.closed) throw new Error(closedClientMessage);
    const sql = queryText(args[0]);
    if (hasTransactionControl(sql)) {
      throw new Error('PostgreSQL transaction control requires database.transaction()');
    }
    return this.withConnection(session => session.client.query<Row>(...args));
  }
  async #schemaCreation(id: string, application = this.schemaName, control = this.controlSchema): Promise<SchemaCreation> {
    const { rows } = await this.client.query<Omit<SchemaCreation, 'id'>>(
      'SELECT pg_catalog.to_regnamespace($1)::oid::text AS "applicationOid", pg_catalog.to_regnamespace($2)::oid::text AS "controlOid"',
      [q(application), q(control)]);
    return { id, ...rows[0] };
  }
  async #hasSchemaCreation(owner: SchemaCreation, control = this.controlSchema) {
    const { rows } = await this.client.query<{ value: string }>(`SELECT value FROM ${q(control)}.state WHERE key = 'schemaCreation'`);
    return rows[0]?.value === JSON.stringify(owner);
  }
  async assertTransferTargetOwnership(): Promise<void> {
    const id = this.root.#expectedCreationId ?? schemaCreationOwners.get(this.root)?.id;
    if (!id) return;
    if (!this.connectionSession) return this.withConnection(session => session.assertTransferTargetOwnership());
    if (!await this.#hasSchemaCreation(await this.#schemaCreation(id))) {
      throw new Error('PostgreSQL target does not belong to this schema creation');
    }
  }
  async initialize(creationId: string = randomUUID()): Promise<SchemaCreation> {
    if (!this.connectionSession) return this.withConnection(database => database.initialize(creationId));
    await this.client.query('BEGIN');
    let committing = false;
    try {
      await this.client.query(`CREATE SCHEMA ${q(this.schemaName)}`);
      await this.client.query(`CREATE SCHEMA ${q(this.controlSchema)}`);
      await this.client.query(`SET LOCAL search_path TO ${q(this.schemaName)}, pg_catalog`);
      await this.client.query(nativeTextFunctionStatements(this.schemaName));
      const statements = dependencyOrder().map(table => shortenDdl(createTableSql(table, 'postgres')));
      for (const table of nativeModel.tables) for (const index of table.indices) statements.push(shortenDdl(createIndexSql(table, index, 'postgres', { schema: this.schemaName })));
      statements.push(`CREATE TABLE ${q(this.controlSchema)}.state (key text PRIMARY KEY, value text NOT NULL)`,
        ...postgresRelationOrderStatements(this.schemaName, this.controlSchema));
      // These trusted, parameter-free definitions have one transaction and no
      // intermediate consumer. Send their original order in one simple query;
      // PostgreSQL still stops at the first error and the owner rolls back.
      await this.client.query(statements.join(';\n'));
      await this.setState('modelHash', modelHash);
      await this.setState(nativeMapOrderVersionKey, '1');
      await this.setState('schemaFingerprint', hash(await this.inspectSchema()));
      await this.setState('controlSchemaFingerprint', hash(await this.inspectControlSchema()));
      const owner = await this.#schemaCreation(creationId);
      await this.client.query(`INSERT INTO ${q(this.controlSchema)}.state (key, value) VALUES ('schemaCreation', $1)`,
        [JSON.stringify(owner)]);
      committing = true;
      const result = await this.client.query('COMMIT');
      if (result?.command !== undefined && result.command !== 'COMMIT') {
        throw new Error(`PostgreSQL schema initialization commit ended with ${result.command}`);
      }
      return owner;
    } catch (error) {
      if (committing) {
        this.discardConnection(error);
        throw error;
      }
      try { await this.client.query('ROLLBACK'); }
      catch (rollbackError) {
        this.discardConnection(rollbackError);
        const message = failureProperty(error, 'message');
        throw new AggregateError([error, rollbackError], message === undefined ? undefined : `${message}`, { cause: error });
      }
      throw error;
    }
  }
  async setState(key: string, value: string, { ifAbsent = false } = {}) {
    if (key === 'schemaCreation') throw new Error('PostgreSQL schema creation ownership is immutable');
    if (key === 'instanceBinding') throw new Error('The PostgreSQL instance binding is write-once; use writeInstanceBinding');
    if (key === 'nativeEnvelope') throw new Error('The PostgreSQL native envelope is write-once; use writeNativeEnvelope');
    if (key === 'transferReceipt') throw new Error('The PostgreSQL transfer receipt is write-once; use writeTransferReceipt');
    if (key === portableMountContractStateKey && !ifAbsent) throw new Error('The PostgreSQL portable VFS mount contract is write-once');
    const conflictAction = ifAbsent ? 'DO NOTHING' : 'DO UPDATE SET value = EXCLUDED.value';
    await this.client.query(`INSERT INTO ${q(this.controlSchema)}.state (key, value) VALUES ($1, $2) ON CONFLICT (key) ${conflictAction}`, [key, value]);
  }
  async getState(key: string): Promise<string | undefined> {
    return (await this.client.query<{ value: string }>(`SELECT value FROM ${q(this.controlSchema)}.state WHERE key = $1`, [key])).rows[0]?.value;
  }
  async readInstanceBinding() {
    const value = await this.getState('instanceBinding');
    if (value === undefined) return null;
    let parsed: unknown;
    try { parsed = JSON.parse(value); }
    catch { throw new Error('Stored PostgreSQL instance binding is not valid JSON'); }
    try { return canonicalInstanceBinding(parsed); }
    catch (error) { throw new Error(`Stored PostgreSQL instance binding is invalid: ${failureProperty(error, 'message')}`, { cause: error }); }
  }
  async writeInstanceBinding(binding: unknown) {
    const canonical = canonicalInstanceBinding(binding);
    await this.client.query(`INSERT INTO ${q(this.controlSchema)}.state (key, value) VALUES ('instanceBinding', $1) ON CONFLICT (key) DO NOTHING`, [JSON.stringify(canonical)]);
    return this.validateInstanceBinding(canonical);
  }
  async validateInstanceBinding(expected: unknown) {
    const canonical = canonicalInstanceBinding(expected);
    const actual = await this.readInstanceBinding();
    if (!actual) throw new Error('PostgreSQL instance binding is missing');
    if (JSON.stringify(actual) !== JSON.stringify(canonical)) throw new Error('PostgreSQL instance binding differs');
    return actual;
  }
  async readNativeEnvelope() {
    const value = await this.getState('nativeEnvelope');
    if (value === undefined) return null;
    try { return parseNativeEnvelope(value); }
    catch (error) { throw new Error(`Stored PostgreSQL native envelope is invalid: ${failureProperty(error, 'message')}`, { cause: error }); }
  }
  async writeNativeEnvelope(envelope: unknown) {
    const serialized = serializeNativeEnvelope(envelope);
    await this.client.query(`INSERT INTO ${q(this.controlSchema)}.state (key, value) VALUES ('nativeEnvelope', $1) ON CONFLICT (key) DO NOTHING`, [serialized]);
    const actual = await this.getState('nativeEnvelope');
    if (actual !== serialized) {
      if (actual !== undefined) await this.readNativeEnvelope();
      throw new Error('PostgreSQL native envelope differs');
    }
    return parseNativeEnvelope(actual);
  }
  async readTransferReceipt() {
    const value = await this.getState('transferReceipt');
    if (value === undefined) return null;
    let parsed: unknown;
    try { parsed = JSON.parse(value); }
    catch { throw new Error('Stored PostgreSQL transfer receipt is not valid JSON'); }
    try { return canonicalTransferReceipt(parsed); }
    catch (error) { throw new Error(`Stored PostgreSQL transfer receipt is invalid: ${failureProperty(error, 'message')}`, { cause: error }); }
  }
  async writeTransferReceipt(receipt: unknown) {
    if (!this.inTransaction) throw new Error('The PostgreSQL transfer receipt requires an active migration transaction');
    const canonical = canonicalTransferReceipt(receipt);
    const serialized = JSON.stringify(canonical);
    await this.client.query(`INSERT INTO ${q(this.controlSchema)}.state (key, value) VALUES ('transferReceipt', $1) ON CONFLICT (key) DO NOTHING`, [serialized]);
    const actual = await this.getState('transferReceipt');
    if (actual !== serialized) {
      if (actual !== undefined) await this.readTransferReceipt();
      throw new Error('PostgreSQL transfer receipt differs');
    }
    return canonicalTransferReceipt(JSON.parse(actual));
  }
  async databaseIdentity() {
    const { rows } = await this.client.query<{
      database_name: string; database_oid: string; server_address: string | null; server_port: number | null;
    }>(`SELECT d.datname AS database_name, d.oid::text AS database_oid,
      inet_server_addr()::text AS server_address, inet_server_port() AS server_port
      FROM pg_database d WHERE d.datname = current_database()`);
    const value = rows[0];
    if (!value) throw new Error('PostgreSQL database identity is unavailable');
    return {
      database: value.database_name,
      databaseOid: value.database_oid,
      serverAddress: value.server_address ?? this.client.host ?? null,
      serverPort: value.server_port ?? this.client.port ?? null,
    };
  }
  async inspectSchema(schemaName = this.schemaName): Promise<SchemaSnapshot> {
    if (!this.connectionSession) return this.withConnection(database => database.inspectSchema(schemaName));
    const namespaces = (await this.client.query(`SELECT n.nspname,
      pg_catalog.pg_get_userbyid(n.nspowner) AS owner, n.nspacl AS privileges,
      pg_catalog.has_schema_privilege(n.oid, 'USAGE') AS usable,
      pg_catalog.has_schema_privilege(n.oid, 'CREATE') AS creatable
      FROM pg_catalog.pg_namespace n WHERE n.nspname = $1`, [schemaName])).rows;
    const defaultPrivileges = (await this.client.query(`SELECT
      pg_catalog.pg_get_userbyid(d.defaclrole) AS owner,
      namespace.nspname AS schema_name, d.defaclobjtype AS object_type, d.defaclacl AS privileges
      FROM pg_catalog.pg_default_acl d
      JOIN pg_catalog.pg_namespace target ON target.nspname = $1
      LEFT JOIN pg_catalog.pg_namespace namespace ON namespace.oid = d.defaclnamespace
      WHERE d.defaclrole = target.nspowner
        AND (d.defaclnamespace = 0 OR d.defaclnamespace = target.oid)
      ORDER BY namespace.nspname COLLATE pg_catalog."C" NULLS FIRST,
        d.defaclobjtype::text COLLATE pg_catalog."C"`, [schemaName])).rows;
    const columns = (await this.client.query(`SELECT c.table_name, c.column_name, c.ordinal_position,
      c.data_type, c.is_nullable, c.column_default, c.is_identity, c.identity_generation,
      c.is_generated, c.generation_expression, c.collation_name, attribute.attacl AS privileges
      FROM information_schema.columns c
      JOIN pg_catalog.pg_namespace namespace ON namespace.nspname = c.table_schema
      JOIN pg_catalog.pg_class relation ON relation.relnamespace = namespace.oid
        AND relation.relname = c.table_name
      JOIN pg_catalog.pg_attribute attribute ON attribute.attrelid = relation.oid
        AND attribute.attname = c.column_name AND NOT attribute.attisdropped
      WHERE c.table_schema = $1
      ORDER BY c.table_name COLLATE pg_catalog."C", c.ordinal_position`, [schemaName])).rows;
    const constraints = (await this.client.query(`SELECT relation.relname AS table_name,
      constraint_definition.conname, constraint_definition.contype,
      pg_catalog.pg_get_constraintdef(constraint_definition.oid) AS definition
      FROM pg_catalog.pg_constraint constraint_definition
      JOIN pg_catalog.pg_class relation ON relation.oid = constraint_definition.conrelid
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
      WHERE namespace.nspname = $1
      ORDER BY relation.relname COLLATE pg_catalog."C",
        constraint_definition.conname COLLATE pg_catalog."C"`, [schemaName])).rows;
    const indices = (await this.client.query(`SELECT tablename, indexname, indexdef
      FROM pg_catalog.pg_indexes WHERE schemaname = $1
      ORDER BY tablename COLLATE pg_catalog."C", indexname COLLATE pg_catalog."C"`, [schemaName])).rows;
    const indexState = (await this.client.query(`SELECT table_relation.relname AS table_name,
      index_relation.relname AS index_name, index_definition.indisunique, index_definition.indisprimary,
      index_definition.indisexclusion, index_definition.indimmediate, index_definition.indisclustered,
      index_definition.indisvalid, index_definition.indcheckxmin, index_definition.indisready,
      index_definition.indislive, index_definition.indisreplident
      FROM pg_catalog.pg_index index_definition
      JOIN pg_catalog.pg_class index_relation ON index_relation.oid = index_definition.indexrelid
      JOIN pg_catalog.pg_class table_relation ON table_relation.oid = index_definition.indrelid
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = table_relation.relnamespace
      WHERE namespace.nspname = $1
      ORDER BY table_relation.relname COLLATE pg_catalog."C",
        index_relation.relname COLLATE pg_catalog."C"`, [schemaName])).rows;
    const relations = (await this.client.query(`SELECT relation.relname, relation.relkind,
      relation.relpersistence, relation.relreplident, relation.relispartition, relation.relispopulated,
      relation.reloptions, pg_catalog.pg_get_userbyid(relation.relowner) AS owner,
      relation.relacl AS privileges, tablespace.spcname AS tablespace,
      access_method.amname AS access_method
      FROM pg_catalog.pg_class relation
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
      LEFT JOIN pg_catalog.pg_tablespace tablespace ON tablespace.oid = relation.reltablespace
      LEFT JOIN pg_catalog.pg_am access_method ON access_method.oid = relation.relam
      WHERE namespace.nspname = $1
      ORDER BY relation.relname COLLATE pg_catalog."C"`, [schemaName])).rows;
    const rules = (await this.client.query(`SELECT relation.relname, rule.rulename, rule.ev_enabled,
      rule.is_instead, pg_catalog.pg_get_ruledef(rule.oid) AS definition
      FROM pg_catalog.pg_rewrite rule
      JOIN pg_catalog.pg_class relation ON relation.oid = rule.ev_class
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
      WHERE namespace.nspname = $1
      ORDER BY relation.relname COLLATE pg_catalog."C", rule.rulename COLLATE pg_catalog."C"`, [schemaName])).rows;
    const inheritance = (await this.client.query(`SELECT child.relname AS child_name,
      parent_namespace.nspname AS parent_schema, parent.relname AS parent_name, inheritance.inhseqno
      FROM pg_catalog.pg_inherits inheritance
      JOIN pg_catalog.pg_class child ON child.oid = inheritance.inhrelid
      JOIN pg_catalog.pg_namespace child_namespace ON child_namespace.oid = child.relnamespace
      JOIN pg_catalog.pg_class parent ON parent.oid = inheritance.inhparent
      JOIN pg_catalog.pg_namespace parent_namespace ON parent_namespace.oid = parent.relnamespace
      WHERE child_namespace.nspname = $1 OR parent_namespace.nspname = $1
      ORDER BY child_namespace.nspname COLLATE pg_catalog."C", child.relname COLLATE pg_catalog."C",
        inheritance.inhseqno, parent_namespace.nspname COLLATE pg_catalog."C",
        parent.relname COLLATE pg_catalog."C"`, [schemaName])).rows;
    const sequences = (await this.client.query(`SELECT sequencename, data_type, start_value::text,
      min_value::text, max_value::text, increment_by::text, cycle, cache_size::text
      FROM pg_catalog.pg_sequences WHERE schemaname = $1
      ORDER BY sequencename COLLATE pg_catalog."C"`, [schemaName])).rows;
    const sequenceOwnership = (await this.client.query(`SELECT sequence.relname AS sequence_name,
      dependency.deptype, owner_namespace.nspname AS owner_schema, owner.relname AS owner_table,
      attribute.attname AS owner_column
      FROM pg_catalog.pg_class sequence
      JOIN pg_catalog.pg_namespace sequence_namespace ON sequence_namespace.oid = sequence.relnamespace
      LEFT JOIN pg_catalog.pg_depend dependency
        ON dependency.classid = 'pg_catalog.pg_class'::pg_catalog.regclass
        AND dependency.objid = sequence.oid
        AND dependency.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
        AND dependency.deptype IN ('a', 'i')
      LEFT JOIN pg_catalog.pg_class owner ON owner.oid = dependency.refobjid
      LEFT JOIN pg_catalog.pg_namespace owner_namespace ON owner_namespace.oid = owner.relnamespace
      LEFT JOIN pg_catalog.pg_attribute attribute ON attribute.attrelid = dependency.refobjid
        AND attribute.attnum = dependency.refobjsubid
      WHERE sequence_namespace.nspname = $1 AND sequence.relkind = 'S'
      ORDER BY sequence.relname COLLATE pg_catalog."C",
        dependency.deptype::text COLLATE pg_catalog."C",
        owner_namespace.nspname COLLATE pg_catalog."C", owner.relname COLLATE pg_catalog."C",
        attribute.attname COLLATE pg_catalog."C"`, [schemaName])).rows;
    const rowSecurity = (await this.client.query(`SELECT relation.relname, relation.relrowsecurity,
      relation.relforcerowsecurity
      FROM pg_catalog.pg_class relation
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
      WHERE namespace.nspname = $1 AND relation.relkind IN ('r', 'p')
      ORDER BY relation.relname COLLATE pg_catalog."C"`, [schemaName])).rows;
    const policies = (await this.client.query(`SELECT tablename, policyname, permissive,
      roles::text, cmd, qual, with_check FROM pg_catalog.pg_policies WHERE schemaname = $1
      ORDER BY tablename COLLATE pg_catalog."C", policyname COLLATE pg_catalog."C"`, [schemaName])).rows;
    const triggers = (await this.client.query(`SELECT relation.relname, trigger_definition.tgname,
      trigger_definition.tgisinternal, trigger_definition.tgenabled,
      pg_catalog.pg_get_triggerdef(trigger_definition.oid) AS definition
      FROM pg_catalog.pg_trigger trigger_definition
      JOIN pg_catalog.pg_class relation ON relation.oid = trigger_definition.tgrelid
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
      WHERE namespace.nspname = $1
      ORDER BY relation.relname COLLATE pg_catalog."C",
        trigger_definition.tgname COLLATE pg_catalog."C"`, [schemaName])).rows;
    const types = (await this.client.query(`SELECT type_definition.typname, type_definition.typlen,
      type_definition.typbyval, type_definition.typtype, type_definition.typcategory,
      type_definition.typispreferred, type_definition.typisdefined, type_definition.typdelim,
      type_definition.typtypmod, type_definition.typndims, type_definition.typnotnull,
      type_definition.typalign, type_definition.typstorage, type_definition.typdefault,
      relation.relname AS relation_name, element_namespace.nspname AS element_schema,
      element_type.typname AS element_name, base_namespace.nspname AS base_schema,
      base_type.typname AS base_name, collation_namespace.nspname AS collation_schema,
      collation_definition.collname AS collation_name,
      pg_catalog.pg_get_userbyid(type_definition.typowner) AS owner,
      type_definition.typacl AS privileges
      FROM pg_catalog.pg_type type_definition
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = type_definition.typnamespace
      LEFT JOIN pg_catalog.pg_class relation ON relation.oid = type_definition.typrelid
      LEFT JOIN pg_catalog.pg_type element_type ON element_type.oid = type_definition.typelem
      LEFT JOIN pg_catalog.pg_namespace element_namespace ON element_namespace.oid = element_type.typnamespace
      LEFT JOIN pg_catalog.pg_type base_type ON base_type.oid = type_definition.typbasetype
      LEFT JOIN pg_catalog.pg_namespace base_namespace ON base_namespace.oid = base_type.typnamespace
      LEFT JOIN pg_catalog.pg_collation collation_definition
        ON collation_definition.oid = type_definition.typcollation
      LEFT JOIN pg_catalog.pg_namespace collation_namespace
        ON collation_namespace.oid = collation_definition.collnamespace
      WHERE namespace.nspname = $1
      ORDER BY type_definition.typname COLLATE pg_catalog."C"`, [schemaName])).rows;
    const typeConstraints = (await this.client.query(`SELECT type_definition.typname,
      constraint_definition.conname, constraint_definition.contype,
      pg_catalog.pg_get_constraintdef(constraint_definition.oid) AS definition
      FROM pg_catalog.pg_constraint constraint_definition
      JOIN pg_catalog.pg_type type_definition ON type_definition.oid = constraint_definition.contypid
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = type_definition.typnamespace
      WHERE namespace.nspname = $1
      ORDER BY type_definition.typname COLLATE pg_catalog."C",
        constraint_definition.conname COLLATE pg_catalog."C"`, [schemaName])).rows;
    const enumLabels = (await this.client.query(`SELECT type_definition.typname,
      enum_definition.enumsortorder::text AS sort_order, enum_definition.enumlabel
      FROM pg_catalog.pg_enum enum_definition
      JOIN pg_catalog.pg_type type_definition ON type_definition.oid = enum_definition.enumtypid
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = type_definition.typnamespace
      WHERE namespace.nspname = $1
      ORDER BY type_definition.typname COLLATE pg_catalog."C", enum_definition.enumsortorder`, [schemaName])).rows;
    const schemaObjects = (await this.client.query(`SELECT object_type, object_name, owner FROM (
      SELECT 'operator'::text AS object_type,
      object.oprname AS object_name, pg_catalog.pg_get_userbyid(object.oprowner) AS owner
      FROM pg_catalog.pg_operator object
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = object.oprnamespace
      WHERE namespace.nspname = $1
      UNION ALL
      SELECT 'collation', object.collname, pg_catalog.pg_get_userbyid(object.collowner)
      FROM pg_catalog.pg_collation object
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = object.collnamespace
      WHERE namespace.nspname = $1
      UNION ALL
      SELECT 'conversion', object.conname, pg_catalog.pg_get_userbyid(object.conowner)
      FROM pg_catalog.pg_conversion object
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = object.connamespace
      WHERE namespace.nspname = $1
      UNION ALL
      SELECT 'operator class', object.opcname, pg_catalog.pg_get_userbyid(object.opcowner)
      FROM pg_catalog.pg_opclass object
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = object.opcnamespace
      WHERE namespace.nspname = $1
      UNION ALL
      SELECT 'operator family', object.opfname, pg_catalog.pg_get_userbyid(object.opfowner)
      FROM pg_catalog.pg_opfamily object
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = object.opfnamespace
      WHERE namespace.nspname = $1
      UNION ALL
      SELECT 'text search configuration', object.cfgname, pg_catalog.pg_get_userbyid(object.cfgowner)
      FROM pg_catalog.pg_ts_config object
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = object.cfgnamespace
      WHERE namespace.nspname = $1
      UNION ALL
      SELECT 'text search dictionary', object.dictname, pg_catalog.pg_get_userbyid(object.dictowner)
      FROM pg_catalog.pg_ts_dict object
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = object.dictnamespace
      WHERE namespace.nspname = $1
      UNION ALL
      SELECT 'text search parser', object.prsname, NULL::name
      FROM pg_catalog.pg_ts_parser object
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = object.prsnamespace
      WHERE namespace.nspname = $1
      UNION ALL
      SELECT 'text search template', object.tmplname, NULL::name
      FROM pg_catalog.pg_ts_template object
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = object.tmplnamespace
      WHERE namespace.nspname = $1
      UNION ALL
      SELECT 'extended statistics', object.stxname, pg_catalog.pg_get_userbyid(object.stxowner)
      FROM pg_catalog.pg_statistic_ext object
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = object.stxnamespace
      WHERE namespace.nspname = $1
      UNION ALL
      SELECT 'extension', object.extname, pg_catalog.pg_get_userbyid(object.extowner)
      FROM pg_catalog.pg_extension object
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = object.extnamespace
      WHERE namespace.nspname = $1
      ) schema_object
      ORDER BY object_type COLLATE pg_catalog."C", object_name COLLATE pg_catalog."C",
        owner COLLATE pg_catalog."C"`, [schemaName])).rows;
    const functions = (await this.client.query(`SELECT p.proname AS function_name,
      pg_catalog.oidvectortypes(p.proargtypes) AS input_types,
      pg_catalog.pg_get_function_result(p.oid) AS result_type,
      l.lanname AS language, p.provolatile AS volatility, p.proisstrict AS is_strict,
      p.prosecdef AS security_definer, p.proleakproof AS leakproof,
      p.proparallel AS parallel_safety, p.prokind AS kind,
      pg_catalog.pg_get_userbyid(p.proowner) AS owner,
      p.proacl AS privileges, pg_catalog.has_function_privilege(p.oid, 'EXECUTE') AS executable,
      p.proconfig AS configuration,
      p.prosrc AS source, pg_catalog.pg_get_functiondef(p.oid) AS definition
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_catalog.pg_language l ON l.oid = p.prolang
      WHERE n.nspname = $1
      ORDER BY p.proname COLLATE pg_catalog."C",
        pg_catalog.oidvectortypes(p.proargtypes) COLLATE pg_catalog."C"`, [schemaName])).rows;
    return {
      namespaces, defaultPrivileges, columns, constraints, indices, indexState, relations, rules,
      inheritance, sequences, sequenceOwnership, rowSecurity, policies, triggers, types,
      typeConstraints, enumLabels, schemaObjects, functions,
    };
  }
  async inspectControlSchema() { return this.inspectSchema(this.controlSchema); }
  async ensureNativeMapOrder(lockTimeoutMs = 30_000) {
    if (await this.getState(nativeMapOrderVersionKey) === '1') return;
    const install = async (db: PostgresDatabase) => {
      const maps = nativeMapOrderTables.map(name => q(db.schemaName) + '.' + q(name));
      await db.client.query('LOCK TABLE ' + maps.join(', ') + ', ' + q(db.controlSchema) + '.state IN SHARE ROW EXCLUSIVE MODE');
      const version = await db.getState(nativeMapOrderVersionKey);
      if (version === '1') return;
      if (version !== undefined) throw new Error('Unsupported PostgreSQL relation map order version');
      await db.preflight({ legacyMaps: true });
      await db.client.query([...postgresRelationOrderStatements(db.schemaName, db.controlSchema, nativeMapOrderTables),
        ...seedLegacyMapOrder(db.schemaName, db.controlSchema)].join(';\n'));
      if (await db.readTransferReceipt()) await db.setState(nativeMapOrderReceiptKey, 'legacy');
      await db.setState(nativeMapOrderVersionKey, '1');
      await db.setState('schemaFingerprint', hash(withoutPostgresRuntimeIndexes(await db.inspectSchema())));
      await db.setState('controlSchemaFingerprint', hash(await db.inspectControlSchema()));
    };
    return this.inTransaction ? install(this) : this.transaction(install, { isolation: 'read-committed', lockTimeoutMs });
  }
  async ensureMediaSegmentStorage() {
    if (await this.getState('mediaSegmentStorageVersion') === '1') return;
    const install = async (db: PostgresDatabase) => {
      const schema = q(db.controlSchema);
      await db.client.query(`LOCK TABLE ${schema}.state IN SHARE ROW EXCLUSIVE MODE`);
      const version = await db.getState('mediaSegmentStorageVersion');
      if (version === '1') return;
      if (version !== undefined) throw new Error('Unsupported playback segment storage version');
      if (await db.getState('controlSchemaFingerprint') !== hash(await db.inspectControlSchema()))
        throw new Error('Cannot extend a modified PostgreSQL control schema');
      await db.client.query(`
        CREATE TABLE ${schema}.intro_skipper_files(name text PRIMARY KEY,digest text NOT NULL);
        CREATE TABLE ${schema}.intro_skipper_chunks(name text,position bigint,data bytea NOT NULL,PRIMARY KEY(name,position));
        CREATE TABLE ${schema}.intro_skipper_protected(item_id bytea,type integer,PRIMARY KEY(item_id,type));
        CREATE TABLE ${schema}.intro_skipper_segments(id bytea PRIMARY KEY,item_id bytea NOT NULL,type integer NOT NULL,start_ticks bigint NOT NULL,end_ticks bigint NOT NULL,position bigint NOT NULL);
        CREATE INDEX ON ${schema}.intro_skipper_segments(item_id);
        CREATE TABLE ${schema}.intro_skipper_format(layout text NOT NULL);
        CREATE TABLE ${schema}.skip_segment_analysis(item_id bytea PRIMARY KEY,signature text NOT NULL)`);
      await db.setState('mediaSegmentStorageVersion', '1');
      await db.setState('controlSchemaFingerprint', hash(await db.inspectControlSchema()));
    };
    return this.inTransaction ? install(this) : this.transaction(install, { isolation: 'read-committed' });
  }
  async preflight({ legacyMaps = false } = {}): Promise<true> {
    if (!this.connectionSession) return this.withConnection(database => database.preflight({ legacyMaps }));
    if (!this.inTransaction) return this.transaction(database => database.preflight({ legacyMaps }), {
      readOnly: true,
      isolation: 'repeatable-read',
    });
    // The preceding reference has the same columns and constraints. Its existing
    // index definitions remain bound to the schema fingerprint recorded at creation.
    const storedModelHash = await this.getState('modelHash');
    if (storedModelHash !== modelHash && storedModelHash !== '1ed5fa7abafc9568504642a57166d95d5da05ad4912c4ff4ca1f93430232eb1c') {
      throw new Error('PostgreSQL model baseline differs');
    }
    const schemaSnapshot = await this.inspectSchema();
    assertNativeTextFunctionDefinitions(schemaSnapshot, this.schemaName);
    if (await this.getState('schemaFingerprint') !== hash(withoutPostgresRuntimeIndexes(schemaSnapshot))) throw new Error('PostgreSQL schema differs from its verified creation state');
    if (await this.getState('controlSchemaFingerprint') !== hash(await this.inspectControlSchema())) throw new Error('PostgreSQL control schema differs from its verified creation state');
    await verifyPostgresRelationOrder(this, { legacyMaps });
    const expectedRuntimeFingerprint = await this.getState(postgresRuntimeSchemaFingerprintKey);
    if (expectedRuntimeFingerprint !== undefined) {
      if (expectedRuntimeFingerprint !== postgresRuntimeSchemaFingerprint(schemaSnapshot)) {
        throw new Error('PostgreSQL runtime schema differs from its verified initialization state');
      }
    }
    const binding = await this.readInstanceBinding();
    const envelope = await this.readNativeEnvelope();
    const receipt = await this.readTransferReceipt();
    if (receipt && (!envelope
      || JSON.stringify(receipt.instanceBinding) !== JSON.stringify(binding)
      || receipt.nativeEnvelopeSha256 !== textHash(serializeNativeEnvelope(envelope)))) {
      throw new Error('PostgreSQL transfer receipt differs from its bound origin metadata');
    }
    return true;
  }
  /** Verify/install runtime definitions and refresh their planner statistics,
   * including after a bulk load into an already initialized empty target. */
  async initializeRuntimeSchema({ lockTimeoutMs = 30_000 } = {}) {
    return this.#initializeRuntimeSchema({ lockTimeoutMs, refreshStatistics: true });
  }
  async refreshLibraryStatistics({ signal }: { signal?: AbortSignal } = {}) {
    const items = q(this.schemaName) + '.' + q('BaseItems');
    const result = await this.client.query<{ populated: boolean }>({ text: `SELECT EXISTS(SELECT 1 FROM ${items}
      WHERE NOT "IsFolder" AND "Type" <> $1) AS populated`, values: [Buffer.from('PLACEHOLDER')], signal });
    if (result.rows[0].populated) await this.#analyzeIndexedTables(signal);
  }

  async #analyzeIndexedTables(signal?: AbortSignal) {
    const tables = [...new Set(postgresRuntimeIndexes.map(index => index.table))];
    await this.client.query({ text: 'ANALYZE ' + tables.map(name => q(this.schemaName) + '.' + q(name)).join(', '), signal });
  }

  async #initializeRuntimeSchema({ lockTimeoutMs, refreshStatistics }: { lockTimeoutMs: number; refreshStatistics: boolean }):
    Promise<Readonly<{ fingerprint: string }>> {
    if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 1) {
      throw new TypeError('lockTimeoutMs must be a positive integer');
    }
    if (!this.connectionSession) {
      return this.withConnection(database => database.#initializeRuntimeSchema({ lockTimeoutMs, refreshStatistics }));
    }
    return this.transaction(async database => {
      await database.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `mediamanager:postgres-runtime-schema:${database.schemaName}`
      ]);
      const storedFingerprint = await database.getState(postgresRuntimeSchemaFingerprintKey);
      let fingerprint;
      if (storedFingerprint !== undefined) {
        fingerprint = postgresRuntimeSchemaFingerprint(await database.inspectSchema());
        if (storedFingerprint !== fingerprint) {
          throw new Error('PostgreSQL runtime schema differs from its verified initialization state');
        }
      } else {
        const statements = [
          ...postgresRuntimeFunctions.map(definition => createPostgresRuntimeFunctionSql(database.schemaName, definition)),
          ...postgresRuntimeIndexes.map(definition => createPostgresRuntimeIndexSql(database.schemaName, definition)),
        ];
        await database.client.query(statements.join(';\n'));
        fingerprint = postgresRuntimeSchemaFingerprint(await database.inspectSchema());
        await database.setState(postgresRuntimeSchemaFingerprintKey, fingerprint);
      }
      // First installation and explicit bulk/startup initialization refresh
      // every indexed table. A cold open only verifies the existing schema;
      // its fingerprint describes definitions, never statistics freshness.
      if (storedFingerprint === undefined || refreshStatistics) {
        await database.#analyzeIndexedTables();
      }
      return Object.freeze({ fingerprint });
    }, { isolation: 'read-committed', lockTimeoutMs });
  }
  async transaction<Result>(callback: ConnectionOperation<Result>, {
    readOnly = false,
    writeLockTables = [],
    isolation = 'repeatable-read',
    signal,
    lockRetryMs = 25,
    lockTimeoutMs
  }: DomainWriteOptions = {}): Promise<Result> {
    if (!this.connectionSession) {
      if (this.inTransaction) throw new Error('Nested or concurrent transactions on this connection are not supported');
      return this.withConnection(database => database.transaction(callback, {
        readOnly, writeLockTables, isolation, signal, lockRetryMs, lockTimeoutMs
      }));
    }
    if (this.inTransaction) throw new Error('Nested or concurrent transactions on this connection are not supported');
    if (!Array.isArray(writeLockTables) || new Set(writeLockTables).size !== writeLockTables.length) {
      throw new TypeError('writeLockTables must contain unique table names');
    }
    const locked = writeLockTables.map(name => tableDefinition(name).name);
    if (readOnly && locked.length) throw new TypeError('A read-only transaction cannot request write locks');
    const isolationSql = { 'read-committed': 'READ COMMITTED', 'repeatable-read': 'REPEATABLE READ' }[isolation];
    if (!isolationSql) throw new TypeError('Unsupported transaction isolation level');
    if (!Number.isSafeInteger(lockRetryMs) || lockRetryMs < 1) throw new TypeError('lockRetryMs must be a positive integer');
    if (lockTimeoutMs !== undefined && (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 1)) {
      throw new TypeError('lockTimeoutMs must be a positive integer');
    }
    const lockDeadline = lockTimeoutMs === undefined ? undefined : Date.now() + lockTimeoutMs;
    const tableLockTimeout = (cause?: unknown) =>
      Object.assign(new Error('PostgreSQL table lock timeout', { cause }), { code: '55P03' });
    this.inTransaction = true;
    try {
      while (true) {
        signal?.throwIfAborted();
        if (lockDeadline !== undefined && Date.now() >= lockDeadline) throw tableLockTimeout();
        let began = true;
        let locking = false;
        let committing = false;
        try {
          await this.client.query(`BEGIN ISOLATION LEVEL ${isolationSql}${readOnly ? ' READ ONLY' : ''}`);
          if (lockDeadline !== undefined) {
            await this.client.query(`SET LOCAL lock_timeout = '${Math.max(1, lockDeadline - Date.now())}ms'`);
          }
          if (locked.length) {
            locking = true;
            await this.client.query(`LOCK TABLE ${locked.map(name => `${q(this.schemaName)}.${q(name)}`).join(', ')} IN EXCLUSIVE MODE NOWAIT`);
            locking = false;
          }
          const result = await callback(this);
          if (readOnly) signal?.throwIfAborted();
          committing = true;
          const { command } = await this.client.query(readOnly && signal ? { text: 'COMMIT', signal } : 'COMMIT');
          began = false;
          if (command === 'ROLLBACK') {
            committing = false;
            throw new Error('PostgreSQL rolled back the transaction instead of committing it.');
          }
          if (command !== 'COMMIT') throw new Error('PostgreSQL returned an unexpected transaction completion tag.');
          return result;
        } catch (error) {
          if (committing) {
            // COMMIT may have reached the server. Quarantine this session and
            // let its connection owner finish the physical disconnect; neither
            // a successful ROLLBACK nor replay can determine the commit outcome.
            this.discardConnection(error);
            throw error;
          }
          if (began) {
            try { await this.client.query('ROLLBACK'); }
            catch (rollbackError) {
              this.discardConnection(rollbackError);
              throw operationFailure([error, rollbackError], 'PostgreSQL transaction and rollback failed.');
            }
          }
          let retryLock = false;
          if (locking) try { retryLock = failureProperty(error, 'code') === '55P03'; }
          catch { /* A diagnostic getter cannot replace the rejected lock operation. */ }
          if (retryLock) {
            signal?.throwIfAborted();
            const remaining = lockDeadline === undefined ? lockRetryMs : lockDeadline - Date.now();
            if (remaining <= 0) throw tableLockTimeout(error);
            await delay(Math.min(lockRetryMs, remaining), undefined, { signal });
            continue;
          }
          throw error;
        }
      }
    } finally { this.inTransaction = false; }
  }
  relationRowsInInsertionOrder<Table extends PostgresRuntimeTable>(name: Table,
    options: RelationOptions & RuntimeConsumerOptions): Promise<NativeRelationPage<PostgresRuntimeTables[Table]>>;
  relationRowsInInsertionOrder<Table extends PostgresRuntimeTable>(name: Table,
    options: RelationOptions & ExchangeConsumerOptions): Promise<NativeRelationPage<PostgresExchangeRow<PostgresRuntimeTables[Table]>>>;
  relationRowsInInsertionOrder<Table extends PostgresRuntimeTable>(name: Table,
    options: RelationOptions & ConsumerOptions):
    Promise<NativeRelationPage<PostgresRuntimeTables[Table] | PostgresExchangeRow<PostgresRuntimeTables[Table]>>>;
  relationRowsInInsertionOrder<Name extends string>(name: PostgresDynamicTable<Name>,
    options: NativeRelationScanOptions): Promise<NativeRelationPage<PostgresRow>>;
  relationRowsInInsertionOrder(name: string, options: NativeRelationScanOptions): Promise<NativeRelationPage<object>> {
    return scanNativeRelationRows(this, name, options);
  }

  rows<Table extends PostgresRuntimeTable>(name: Table,
    options?: PostgresRowsOptions<PostgresRuntimeColumn<NoInfer<Table>>> & RuntimeConsumerOptions & { columns?: never }
  ): Promise<PostgresRuntimeTables[Table][]>;
  rows<Table extends PostgresRuntimeTable, Field extends PostgresRuntimeColumn<Table> = PostgresRuntimeColumn<Table>>(
    name: Table, options?: PostgresRowsOptions<PostgresRuntimeColumn<NoInfer<Table>>, Field> & RuntimeConsumerOptions
  ): Promise<Pick<PostgresRuntimeTables[Table], Field>[]>;
  rows<Table extends PostgresRuntimeTable, Field extends PostgresRuntimeColumn<Table> = PostgresRuntimeColumn<Table>>(
    name: Table, options: PostgresRowsOptions<PostgresRuntimeColumn<NoInfer<Table>>, Field> & ExchangeConsumerOptions
  ): Promise<Pick<PostgresExchangeRow<PostgresRuntimeTables[Table]>, Field>[]>;
  rows<Table extends PostgresRuntimeTable, Field extends PostgresRuntimeColumn<Table> = PostgresRuntimeColumn<Table>>(
    name: Table, options: PostgresRowsOptions<PostgresRuntimeColumn<NoInfer<Table>>, Field> & ConsumerOptions
  ): Promise<(Pick<PostgresRuntimeTables[Table], Field> | Pick<PostgresExchangeRow<PostgresRuntimeTables[Table]>, Field>)[]>;
  rows<const Name extends string>(name: PostgresDynamicTable<Name>,
    options?: PostgresRowsOptions & ConsumerOptions): Promise<PostgresRow[]>;
  async rows(name: string, {
    where = {}, whereIn = {}, whereAny = {}, whereNotNull = [], columns, orderBy, limit, offset = 0,
    after, consumer = 'runtime'
  }: PostgresRowsOptions & ConsumerOptions = {}): Promise<object[]> {
    const table = tableDefinition(name);
    if (!whereIn || typeof whereIn !== 'object' || Array.isArray(whereIn)) throw new TypeError('whereIn must be a column-to-array object');
    if (!whereAny || typeof whereAny !== 'object' || Array.isArray(whereAny)) throw new TypeError('whereAny must be a column-to-array object');
    if (!Array.isArray(whereNotNull) || new Set(whereNotNull).size !== whereNotNull.length) {
      throw new TypeError('whereNotNull must contain unique column names');
    }
    const selected = columns === undefined ? table.columns : (() => {
      if (!Array.isArray(columns) || !columns.length || new Set(columns).size !== columns.length) {
        throw new TypeError('columns must contain unique column names');
      }
      return columns.map((key: string) => columnDefinition(table, key));
    })();
    if (after !== undefined) {
      if (!after || typeof after !== 'object' || Array.isArray(after)
        || Object.keys(after).length !== table.primaryKey.length
        || table.primaryKey.some(key => !Object.hasOwn(after, key))) {
        throw new TypeError('after must contain exactly the complete primary key');
      }
      if (orderBy !== undefined || offset !== 0) {
        throw new TypeError('after keyset pagination requires the default primary-key order and zero offset');
      }
    }
    const args: (PostgresParameter | readonly PostgresParameter[])[] = [];
    const predicates = Object.entries(where).map(([key, value]) => { const column = columnDefinition(table, key); if (value === null) return `${q(key)} IS NULL`; args.push(encodeValue(column, value, 'postgres')); return `${q(key)} = $${args.length}`; });
    for (const [key, values] of Object.entries(whereIn)) {
      const column = columnDefinition(table, key), encoded = encodeValueSet(column, values, 'postgres');
      const clauses = [];
      if (encoded.values.length) {
        args.push(encoded.values);
        clauses.push(`${q(key)} = ANY($${args.length}::${postgresColumnType(column)}[])`);
      }
      if (encoded.includesNull) clauses.push(`${q(key)} IS NULL`);
      predicates.push(clauses.length ? `(${clauses.join(' OR ')})` : 'FALSE');
    }
    const anyPredicates = [];
    for (const [key, values] of Object.entries(whereAny)) {
      const column = columnDefinition(table, key), encoded = encodeValueSet(column, values, 'postgres');
      const clauses = [];
      if (encoded.values.length) {
        args.push(encoded.values);
        clauses.push(`${q(key)} = ANY($${args.length}::${postgresColumnType(column)}[])`);
      }
      if (encoded.includesNull) clauses.push(`${q(key)} IS NULL`);
      anyPredicates.push(clauses.length ? `(${clauses.join(' OR ')})` : 'FALSE');
    }
    if (anyPredicates.length) predicates.push(`(${anyPredicates.join(' OR ')})`);
    for (const key of whereNotNull) { columnDefinition(table, key); predicates.push(`${q(key)} IS NOT NULL`); }
    if (after !== undefined) {
      const placeholders = table.primaryKey.map(key => {
        args.push(encodeValue(columnDefinition(table, key), after[key], 'postgres'));
        return `$${args.length}`;
      });
      predicates.push(`ROW(${table.primaryKey.map(q).join(', ')}) > ROW(${placeholders.join(', ')})`);
    }
    const order = orderBy ?? table.primaryKey.map(column => ({ column, direction: 'ASC' as const }));
    const ordering = order.map(({ column, direction = 'ASC' }) => {
      columnDefinition(table, column);
      if (!['ASC', 'DESC'].includes(direction)) throw new Error('Invalid sort direction');
      // Primary-key cells cannot be null. Use the primary index's default
      // ordering; explicit sorts retain the cross-dialect null placement.
      return `${q(column)} ${direction}${orderBy === undefined ? '' : ` NULLS ${direction === 'ASC' ? 'FIRST' : 'LAST'}`}`;
    }).join(', ');
    let sql = `SELECT ${selected.map(column => q(column.name)).join(', ')} FROM ${q(name)}${predicates.length ? ` WHERE ${predicates.join(' AND ')}` : ''} ORDER BY ${ordering}`;
    if (limit !== undefined) { if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid pagination'); args.push(limit, offset); sql += ` LIMIT $${args.length - 1} OFFSET $${args.length}`; }
    return (await this.client.query(sql, args)).rows.map(row => decodeRow(row, selected, consumer));
  }
  insert<Table extends PostgresRuntimeTable>(name: Table, values: PostgresRow,
    options?: RuntimeConsumerOptions): Promise<PostgresRuntimeTables[Table]>;
  insert<Table extends PostgresRuntimeTable>(name: Table, values: PostgresRow,
    options: ExchangeConsumerOptions): Promise<PostgresExchangeRow<PostgresRuntimeTables[Table]>>;
  insert<Table extends PostgresRuntimeTable>(name: Table, values: PostgresRow,
    options: ConsumerOptions): Promise<PostgresRuntimeTables[Table] | PostgresExchangeRow<PostgresRuntimeTables[Table]>>;
  insert<const Name extends string>(name: PostgresDynamicTable<Name>, values: PostgresRow,
    options?: ConsumerOptions): Promise<PostgresRow>;
  async insert(name: string, values: PostgresRow, { consumer = 'runtime' }: ConsumerOptions = {}): Promise<object> {
    const table = tableDefinition(name);
    const names = Object.keys(values);
    for (const column of table.columns) if (!column.nullable && !column.generated && !names.includes(column.name)) throw new TypeError(`Missing ${name}.${column.name}`);
    const args = names.map((key) => encodeValue(columnDefinition(table, key), values[key], 'postgres'));
    const { rows } = await this.client.query(`INSERT INTO ${q(name)} (${names.map(q).join(', ')}) VALUES (${names.map((_, index) => `$${index + 1}`).join(', ')}) RETURNING *`, args);
    return decodeRow(rows[0], table.columns, consumer);
  }
  async insertBatch(name: string, values: readonly PostgresRow[]): Promise<bigint> {
    if (!this.connectionSession) return this.withConnection(database => database.insertBatch(name, values));
    const table = tableDefinition(name);
    if (!Array.isArray(values)) throw new TypeError('Batch insert values must be an array');
    if (!values.length) return 0n;
    const first = values[0];
    if (!first || typeof first !== 'object' || Array.isArray(first)) {
      throw new TypeError(`Batch inserts require a consistent ${name} row shape`);
    }
    const firstNames = Object.keys(first);
    const columns = table.columns.filter(column => Object.hasOwn(first, column.name));
    for (const columnName of firstNames) columnDefinition(table, columnName);
    for (const column of table.columns) {
      if (!column.nullable && !column.generated && !Object.hasOwn(first, column.name)) {
        throw new TypeError(`Missing ${name}.${column.name}`);
      }
    }
    if (!columns.length) throw new TypeError(`Batch inserts require at least one ${name} column`);
    for (const row of values) {
      if (!row || typeof row !== 'object' || Array.isArray(row)
        || Object.keys(row).length !== firstNames.length
        || columns.some(column => !Object.hasOwn(row, column.name))) {
        throw new TypeError(`Batch inserts require a consistent ${name} row shape`);
      }
    }
    const maximumParameters = 65_535;
    const rowsPerStatement = Math.floor(maximumParameters / columns.length);
    if (rowsPerStatement < 1) throw new Error(`${name} has too many columns for a PostgreSQL batch insert`);
    let inserted = 0n;
    for (let start = 0; start < values.length; start += rowsPerStatement) {
      const batch = values.slice(start, start + rowsPerStatement);
      const args: PostgresParameter[] = [];
      const tuples = batch.map((row: PostgresRow) => `(${columns.map(column => {
        args.push(encodeValue(column, row[column.name], 'postgres'));
        return `$${args.length}`;
      }).join(', ')})`);
      const result = await this.client.query(
        `INSERT INTO ${q(name)} (${columns.map(column => q(column.name)).join(', ')}) VALUES ${tuples.join(', ')}`,
        args
      );
      if (result.rowCount !== batch.length) throw new Error(`PostgreSQL batch insert count mismatch for ${name}`);
      inserted += BigInt(result.rowCount);
    }
    return inserted;
  }
  upsert<Table extends PostgresRuntimeTable>(name: Table, values: PostgresRow,
    options?: RuntimeConsumerOptions): Promise<PostgresRuntimeTables[Table]>;
  upsert<Table extends PostgresRuntimeTable>(name: Table, values: PostgresRow,
    options: ExchangeConsumerOptions): Promise<PostgresExchangeRow<PostgresRuntimeTables[Table]>>;
  upsert<Table extends PostgresRuntimeTable>(name: Table, values: PostgresRow,
    options: ConsumerOptions): Promise<PostgresRuntimeTables[Table] | PostgresExchangeRow<PostgresRuntimeTables[Table]>>;
  upsert<const Name extends string>(name: PostgresDynamicTable<Name>, values: PostgresRow,
    options?: ConsumerOptions): Promise<PostgresRow>;
  async upsert(name: string, values: PostgresRow, { consumer = 'runtime' }: ConsumerOptions = {}): Promise<object> {
    const table = tableDefinition(name);
    const names = Object.keys(values);
    if (table.primaryKey.some(key => !names.includes(key))) throw new Error('Upserts require a complete primary key');
    for (const column of table.columns) if (!column.nullable && !column.generated && !names.includes(column.name)) throw new TypeError(`Missing ${name}.${column.name}`);
    const args = names.map(key => encodeValue(columnDefinition(table, key), values[key], 'postgres'));
    const changes = table.columns.filter(column => !column.generated && !table.primaryKey.includes(column.name));
    const assignments = changes.length
      ? changes.map(column => `${q(column.name)} = EXCLUDED.${q(column.name)}`).join(', ')
      : `${q(table.primaryKey[0])} = EXCLUDED.${q(table.primaryKey[0])}`;
    const { rows } = await this.client.query(`INSERT INTO ${q(name)} (${names.map(q).join(', ')}) VALUES (${names.map((_, index) => `$${index + 1}`).join(', ')}) ON CONFLICT (${table.primaryKey.map(q).join(', ')}) DO UPDATE SET ${assignments} RETURNING *`, args);
    return decodeRow(rows[0], table.columns, consumer);
  }
  async update(name: string, keys: PostgresRow, values: PostgresRow,
    { rowVersion }: { rowVersion?: number | bigint } = {}): Promise<bigint> {
    const table = tableDefinition(name);
    if (table.primaryKey.some((key) => !(key in keys))) throw new Error('Updates require a complete primary key');
    const changes = { ...values };
    if (rowVersion !== undefined) changes.RowVersion = (BigInt(rowVersion) + 1n) & 4294967295n;
    if (!Object.keys(changes).length) throw new TypeError('An update requires at least one changed value.');
    const args = Object.entries(changes).map(([key, value]) => encodeValue(columnDefinition(table, key), value, 'postgres'));
    const conditions = Object.entries(keys).map(([key, value]) => {
      const column = columnDefinition(table, key);
      if (value === null) return `${q(key)} IS NULL`;
      args.push(encodeValue(column, value, 'postgres')); return `${q(key)} = $${args.length}`;
    });
    if (rowVersion !== undefined) { args.push(encodeValue(columnDefinition(table, 'RowVersion'), rowVersion, 'postgres')); conditions.push(`"RowVersion" = $${args.length}`); }
    const result = await this.client.query(`UPDATE ${q(name)} SET ${Object.keys(changes).map((key, index) => `${q(key)} = $${index + 1}`).join(', ')} WHERE ${conditions.join(' AND ')}`, args);
    if (rowVersion !== undefined && result.rowCount === 0) throw new Error('Concurrency conflict');
    return changedRows(result.rowCount);
  }
  async updateWhere(name: string, where: PostgresRow, values: PostgresRow,
    { whereIn = {} }: { whereIn?: PostgresValueLists } = {}): Promise<bigint> {
    const table = tableDefinition(name), changes = Object.entries(values);
    if (!changes.length) throw new TypeError('A bulk update requires at least one changed value.');
    if (!whereIn || typeof whereIn !== 'object' || Array.isArray(whereIn)) throw new TypeError('whereIn must be a column-to-array object');
    const args: (PostgresParameter | readonly PostgresParameter[])[] =
      changes.map(([key, value]) => encodeValue(columnDefinition(table, key), value, 'postgres'));
    const conditions = Object.entries(where).map(([key, value]) => {
      const column = columnDefinition(table, key);
      if (value === null) return `${q(key)} IS NULL`;
      args.push(encodeValue(column, value, 'postgres')); return `${q(key)} = $${args.length}`;
    });
    for (const [key, values] of Object.entries(whereIn)) {
      const column = columnDefinition(table, key), encoded = encodeValueSet(column, values, 'postgres');
      const clauses = [];
      if (encoded.values.length) {
        args.push(encoded.values);
        clauses.push(`${q(key)} = ANY($${args.length}::${postgresColumnType(column)}[])`);
      }
      if (encoded.includesNull) clauses.push(`${q(key)} IS NULL`);
      conditions.push(clauses.length ? `(${clauses.join(' OR ')})` : 'FALSE');
    }
    if (!conditions.length) throw new TypeError('A bulk update requires a nonempty predicate.');
    const result = await this.client.query(`UPDATE ${q(name)} SET ${changes.map(([key], index) => `${q(key)} = $${index + 1}`).join(', ')} WHERE ${conditions.join(' AND ')}`, args);
    return changedRows(result.rowCount);
  }
  async delete(name: string, keys: PostgresRow): Promise<bigint> {
    const table = tableDefinition(name);
    if (table.primaryKey.some((key) => !(key in keys))) throw new Error('Deletes require a complete primary key');
    return this.deleteWhere(name, keys);
  }
  async deleteWhere(name: string, where: PostgresRow, { whereIn = {} }: { whereIn?: PostgresValueLists } = {}): Promise<bigint> {
    const table = tableDefinition(name), entries = Object.entries(where);
    if (!whereIn || typeof whereIn !== 'object' || Array.isArray(whereIn)) throw new TypeError('whereIn must be a column-to-array object');
    const args: (PostgresParameter | readonly PostgresParameter[])[] = [];
    const conditions = entries.map(([key, value]) => {
      const column = columnDefinition(table, key);
      if (value === null) return `${q(key)} IS NULL`;
      args.push(encodeValue(column, value, 'postgres')); return `${q(key)} = $${args.length}`;
    });
    for (const [key, values] of Object.entries(whereIn)) {
      const column = columnDefinition(table, key), encoded = encodeValueSet(column, values, 'postgres');
      const clauses = [];
      if (encoded.values.length) {
        args.push(encoded.values);
        clauses.push(`${q(key)} = ANY($${args.length}::${postgresColumnType(column)}[])`);
      }
      if (encoded.includesNull) clauses.push(`${q(key)} IS NULL`);
      conditions.push(clauses.length ? `(${clauses.join(' OR ')})` : 'FALSE');
    }
    if (!conditions.length) throw new TypeError('A bulk delete requires a nonempty predicate.');
    const result = await this.client.query(`DELETE FROM ${q(name)} WHERE ${conditions.join(' AND ')}`, args);
    return changedRows(result.rowCount);
  }
  async resetSequences(sequences: readonly { name: string; seq: number | bigint | string }[] = []): Promise<void> {
    if (!this.connectionSession) return this.withConnection(database => database.resetSequences(sequences));
    for (const table of nativeModel.tables) for (const column of table.columns.filter((entry) => entry.generated)) {
      const { rows } = await this.client.query<{ maximum: bigint | null }>(`SELECT MAX(${q(column.name)})::bigint AS maximum FROM ${q(table.name)}`);
      const imported = sequences.find((entry) => entry.name === table.name)?.seq ?? 0n;
      const maximum = [BigInt(rows[0].maximum ?? 0), BigInt(imported), 0n].reduce((a, b) => a > b ? a : b);
      await this.client.query('SELECT setval(pg_get_serial_sequence($1, $2), $3::bigint, $4)', [`${q(this.schemaName)}.${q(table.name)}`, column.name, (maximum || 1n).toString(), maximum > 0n]);
    }
  }
  async sequenceState(): Promise<NativeSequence[]> {
    if (!this.connectionSession) return this.withConnection(database => database.sequenceState());
    const result: NativeSequence[] = [];
    for (const table of nativeModel.tables) for (const column of table.columns.filter((entry) => entry.generated)) {
      const sequence = (await this.client.query<{ name: string }>('SELECT pg_get_serial_sequence($1, $2) AS name', [`${q(this.schemaName)}.${q(table.name)}`, column.name])).rows[0].name;
      const state = (await this.client.query<{ last_value: bigint; is_called: boolean }>(`SELECT last_value, is_called FROM ${sequence}`)).rows[0];
      if (state.is_called) result.push({ name: table.name, seq: state.last_value });
    }
    return result;
  }
  async close(): Promise<void> {
    if (this.connectionSession) throw new Error('A PostgreSQL operation session cannot close its pool');
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      const errors: unknown[] = [];
      const pools = [this.pool, this.#childPool, ...this.#backgroundPools.values()].filter(pool => pool !== undefined);
      for (const result of await Promise.allSettled(pools.map(pool => Promise.resolve().then(() => pool.end())))) {
        if (result.status === 'rejected') errors.push(result.reason);
      }
      // Pool.end removes clients before their asynchronous disconnects finish.
      // Retain ownership until every admitted physical connection has ended.
      for (const result of await Promise.allSettled([...rootResource(this, 'connectionEnds')])) {
        if (result.status === 'rejected') errors.push(result.reason);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, 'PostgreSQL database could not close every pooled resource');
    })();
    return this.closePromise;
  }
}
