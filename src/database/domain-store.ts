import { AsyncLocalStorage } from 'node:async_hooks';
import { acquirePostgresWriteLock, releasePostgresWriteLock } from './postgres-write-lock.js';
import type { PostgresWriteLockConnection, PostgresWriteLockOptions } from './postgres-write-lock.js';
import type { PostgresStore, PostgresTransactionOptions } from './query-contracts.js';
import { operationFailure } from '../core/operation-failure.js';

const postgresOperationAdmission = Symbol('postgres-operation-admission');
const childAdmission = Symbol('postgres-child-admission');
const backgroundSessionAdmission = Symbol('postgres-background-session-admission');

export type DomainOperation<Database, Result> = (database: Database) => Result | PromiseLike<Result>;
type ConnectionAdmission<Database> = <Result>(operation: DomainOperation<Database, Result>) => Promise<Result>;
export type DomainBackgroundJob = 'guide' | 'recording-retention' | 'refresh-people' | 'user-administration';
export type DomainWriteOptions = PostgresTransactionOptions & PostgresWriteLockOptions & {
  writeLockTables?: readonly string[];
};

export interface DomainConnection<Database> extends PostgresWriteLockConnection {
  readonly inTransaction?: boolean;
  transaction<Result>(operation: DomainOperation<Database, Result>, options?: DomainWriteOptions): Promise<Result>;
}

export interface DomainConnectionPool<Database> {
  dialect: string;
  withConnection: ConnectionAdmission<Database>;
  withChildConnection: ConnectionAdmission<Database>;
  withBackgroundConnection<Result>(operation: DomainOperation<Database, Result>, job: DomainBackgroundJob): Promise<Result>;
  runDetached<Result>(operation: () => Result): Result;
  close(): void | PromiseLike<void>;
}

interface WriteScope {
  writeLockDepth: number;
  writeLockTail: Promise<void>;
}

interface OperationScope<Database> extends WriteScope {
  active: boolean;
  transaction: boolean;
  readOnly: boolean;
  pendingPhase?: Promise<void>;
  database: Database;
  finished: Promise<void>;
}

export interface OperationOptions extends PostgresTransactionOptions {
  [postgresOperationAdmission]?: boolean | typeof childAdmission;
  [backgroundSessionAdmission]?: DomainBackgroundJob;
}

const writeLockContext = new AsyncLocalStorage<{ scope: WriteScope; active: boolean }>();

function holdsWriteLock(scope: WriteScope): boolean {
  const held = writeLockContext.getStore();
  return held?.scope === scope && held.active;
}

async function withPostgresWriteLock<Result>(database: PostgresWriteLockConnection, scope: WriteScope,
  operation: () => Result | PromiseLike<Result>, options: PostgresWriteLockOptions = {}): Promise<Result> {
  if (holdsWriteLock(scope)) {
    options.signal?.throwIfAborted();
    return operation();
  }
  const wait = scope.writeLockTail;
  const { promise: turn, resolve: releaseTurn } = Promise.withResolvers<void>();
  scope.writeLockTail = turn;
  try {
    await wait;
    options.signal?.throwIfAborted();
    await acquirePostgresWriteLock(database, options);
    scope.writeLockDepth += 1;
    const token = { scope, active: true };
    let result: { completed: true; value: Result } | { completed: false; error: unknown };
    try { result = { completed: true, value: await writeLockContext.run(token, () => operation()) }; }
    catch (error) { result = { completed: false, error }; }
    finally {
      token.active = false;
      scope.writeLockDepth -= 1;
    }
    try { await releasePostgresWriteLock(database); }
    catch (releaseError) {
      database.discardConnection(releaseError);
      if (!result.completed) {
        throw operationFailure([result.error, releaseError], 'PostgreSQL write and lock release failed.');
      }
      throw releaseError;
    }
    if (!result.completed) throw result.error;
    return result.value;
  } finally { releaseTurn(); }
}

export class DomainStore<Database extends DomainConnection<Database>, Pool extends DomainConnectionPool<Database> = DomainConnectionPool<Database>> implements PostgresStore<Database> {
  #phaseOwner = new AsyncLocalStorage<OperationScope<Database>>();
  #postgresBackgroundTail: Promise<unknown> = Promise.resolve();
  #context = new AsyncLocalStorage<OperationScope<Database>>();
  #userAdministration = new AsyncLocalStorage<{ active: boolean }>();
  #activePostgres = new Set<Promise<unknown>>();
  #closing = false;
  #closePromise: Promise<void> | undefined;

  database: Pool;

  constructor(database: Pool & DomainConnectionPool<Database>) {
    if (!database || database.dialect !== 'postgres' || typeof database.withConnection !== 'function') {
      throw new TypeError('A pooled PostgreSQL database is required.');
    }
    this.database = database;
  }

  run<Result>(operation: DomainOperation<Database, Result>, {
    signal,
    readOnly = false,
    isolation = 'read-committed',
    lockTimeoutMs,
    [backgroundSessionAdmission]: backgroundJob,
    [postgresOperationAdmission]: admitted = false
  }: OperationOptions = {}): Promise<Result> {
    const inherited = this.#context.getStore();
    const needsTransaction = readOnly || isolation === 'repeatable-read' || lockTimeoutMs !== undefined;
    if (inherited?.active) {
      return Promise.resolve().then(async () => {
        while (inherited.pendingPhase && this.#phaseOwner.getStore() !== inherited) await inherited.pendingPhase;
        signal?.throwIfAborted();
        if (needsTransaction && !inherited.transaction && !inherited.database.inTransaction) {
          const phase = Promise.withResolvers<void>();
          inherited.pendingPhase = phase.promise;
          try {
            return await this.#phaseOwner.run(inherited, () => this.transaction(operation, { readOnly, isolation, signal, lockTimeoutMs }));
          } finally {
            inherited.pendingPhase = undefined;
            phase.resolve();
          }
        }
        // A reentrant read in an existing transaction must see its owner's snapshot.
        return operation(inherited.database);
      });
    }
    if (this.#closing && !admitted && !this.#userAdministration.getStore()?.active) return Promise.reject(new Error('Database store is closing'));
    let withConnection = this.database.withConnection.bind(this.database);
    if (admitted === childAdmission) withConnection = this.database.withChildConnection.bind(this.database);
    if (backgroundJob) withConnection = operation => this.database.withBackgroundConnection(operation, backgroundJob);
    const start = () => withConnection(database => {
      signal?.throwIfAborted();
      const { promise: finished, resolve: finishScope } = Promise.withResolvers<void>();
      const scope = { active: true, transaction: false, readOnly: false, writeLockDepth: 0, writeLockTail: Promise.resolve(), database, finished };
      return this.#context.run(scope, async () => {
        try {
          if (needsTransaction) return await this.transaction(operation, { readOnly, isolation, signal, lockTimeoutMs });
          return await operation(database);
        } finally {
          scope.active = false;
          finishScope();
        }
      });
    });
    const task = admitted ? Promise.resolve().then(start)
      : this.#postgresBackgroundTail.then(start);
    this.#activePostgres.add(task);
    void task.finally(() => this.#activePostgres.delete(task)).catch(() => {});
    return task;
  }

  #operationScope(): OperationScope<Database> {
    const scope = this.#context.getStore();
    if (!scope?.active) throw new Error('An active PostgreSQL operation scope is required.');
    return scope;
  }

  transaction<Result>(operation: DomainOperation<Database, Result>, options: DomainWriteOptions = {}): Promise<Result> {
    return this.run(async (database) => {
      const scope = this.#operationScope();
      const ownsPhase = this.#phaseOwner.getStore() === scope;
      const runTransaction = async () => {
        if (scope.transaction) throw new Error('Nested domain transactions are not supported.');
        if (options.readOnly === true) {
          scope.transaction = true;
          scope.readOnly = true;
          try { return await database.transaction(operation, options); }
          finally {
            scope.readOnly = false;
            scope.transaction = false;
          }
        }
        return await withPostgresWriteLock(database, scope, async () => {
          if (scope.transaction) throw new Error('Nested domain transactions are not supported.');
          scope.transaction = true;
          scope.readOnly = false;
          try { return await database.transaction(operation, options); }
          finally { scope.transaction = false; }
        }, options);
      };
      if (ownsPhase) return runTransaction();
      while (scope.pendingPhase && this.#phaseOwner.getStore() !== scope) await scope.pendingPhase;
      options.signal?.throwIfAborted();
      const phase = Promise.withResolvers<void>();
      scope.pendingPhase = phase.promise;
      try { return await this.#phaseOwner.run(scope, runTransaction); }
      finally {
        scope.pendingPhase = undefined;
        phase.resolve();
      }
    }, { signal: options.signal });
  }

  // Some native save flows intentionally span more than one database
  // transaction. Keep those phases on one connection under the same
  // cross-process PostgreSQL writer lock so another runtime cannot interleave.
  serializeWrites<Result>(operation: DomainOperation<Database, Result>, options: PostgresWriteLockOptions = {}): Promise<Result> {
    return this.run(database => {
      const scope = this.#operationScope();
      if (scope.transaction && scope.readOnly) {
        return Promise.reject(new Error('Cannot serialize writes inside a read-only transaction.'));
      }
      return withPostgresWriteLock(database, scope, () => operation(database), options);
    }, { signal: options.signal });
  }

  // Persistence helpers may be used either as top-level operations or from a
  // service that already owns the complete multi-phase writer boundary. Avoid
  // claiming a second boundary in the latter case while retaining standalone
  // cross-process serialization for PostgreSQL.
  ensureSerializedWrites<Result>(operation: DomainOperation<Database, Result>, options: PostgresWriteLockOptions = {}): Promise<Result> {
    const scope = this.#context.getStore();
    if (scope?.active && holdsWriteLock(scope)) {
      return Promise.resolve().then(() => {
        options.signal?.throwIfAborted();
        return operation(scope.database);
      });
    }
    return this.serializeWrites(operation, options);
  }

  // Background work must join the connection queue, not inherit an active
  // request's reentrant scope and run concurrently with that request.
  enqueue<Result>(operation: DomainOperation<Database, Result>, options: PostgresTransactionOptions = {}): Promise<Result> {
    const inherited = this.#context.getStore();
    return this.runDetached(() => {
      if (this.#closing && !inherited?.active) return Promise.reject(new Error('Database store is closing'));
      const predecessor = this.#postgresBackgroundTail;
      const originFinished = inherited?.active && inherited.finished ? inherited.finished : Promise.resolve();
      const task = predecessor.then(() => originFinished)
        .then(() => this.run(operation, {
          ...options,
          [postgresOperationAdmission]: true
        }));
      this.#postgresBackgroundTail = task.catch(() => {});
      this.#activePostgres.add(task);
      void task.finally(() => this.#activePostgres.delete(task)).catch(() => {});
      return task;
    });
  }

  // A service-owned background operation can wait on timers or remote work
  // without reserving a database connection or blocking later requests.
  // Its individual SQL operations acquire their own ordinary store scopes.
  runDetached<Result>(operation: () => Result): Result {
    return this.#userAdministration.exit(() => this.#context.exit(() => this.database.runDetached(operation)));
  }

  // Jobs that own temporary tables need one session through external I/O.
  // Leave the ordinary and awaited-child pools available while they wait.
  runBackgroundSession<Result>(job: DomainBackgroundJob, operation: DomainOperation<Database, Result>,
    { signal }: { signal?: AbortSignal } = {}): Promise<Result> {
    if (this.#closing) return Promise.reject(new Error('Database store is closing'));
    return this.runDetached(() => this.run(operation, { signal, [postgresOperationAdmission]: true, [backgroundSessionAdmission]: job }));
  }

  // User deletion spans token revocation, session shutdown and playlist writes.
  // Serialize eligibility changes across runtimes without holding the writer
  // lock or an ordinary connection needed by any of those operations.
  serializeUserAdministration<Result>(operation: () => Result | PromiseLike<Result>): Promise<Result> {
    if (this.#userAdministration.getStore()?.active) return Promise.resolve().then(operation);
    const caller = this.#context.getStore();
    if (caller?.active && (caller.transaction || caller.database.inTransaction || caller.writeLockDepth > 0 || holdsWriteLock(caller))) {
      return Promise.reject(new Error('User administration must be acquired before a database writer or transaction.'));
    }
    const runInCallerScope = AsyncLocalStorage.snapshot();
    return this.runBackgroundSession('user-administration', database => database.transaction(async () => {
      await database.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`mediamanager:user-administration:${database.schemaName}`]);
      const owner = { active: true };
      try { return await runInCallerScope(() => this.#userAdministration.run(owner, operation)); }
      finally { owner.active = false; }
    }, { isolation: 'read-committed' }));
  }

  // An awaited child must not join a background queue that can itself be
  // waiting for this parent. Its SQL uses a separate pool, since every
  // ordinary connection can be held by a parent awaiting its own child.
  runChild<Result>(operation: DomainOperation<Database, Result>): Promise<Result> {
    const parent = this.#context.getStore();
    if (!parent?.active || parent.transaction || parent.database.inTransaction || parent.writeLockDepth > 0) {
      return Promise.reject(new Error('A domain child requires an active operation outside a transaction or writer lock.'));
    }
    return this.#context.exit(() => this.database.runDetached(() => this.run(operation, {
      [postgresOperationAdmission]: childAdmission
    })));
  }

  currentOperationCompletion() {
    const scope = this.#context.getStore();
    return scope?.active ? scope.finished : undefined;
  }

  async close() {
    if (this.#context.getStore()?.active) throw new Error('Cannot close a DomainStore from an active operation');
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    this.#closePromise = (async () => {
      while (this.#activePostgres.size) {
        await Promise.allSettled([...this.#activePostgres]);
      }
      return this.database.close();
    })();
    return this.#closePromise;
  }
}
