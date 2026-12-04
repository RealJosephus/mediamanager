import { AsyncLocalStorage } from 'node:async_hooks';
import { acquirePostgresWriteLock, releasePostgresWriteLock } from './postgres-write-lock.js';
import { operationFailure } from '../core/operation-failure.js';

const postgresOperationAdmission = Symbol('postgres-operation-admission');
const childAdmission = Symbol('postgres-child-admission');
const backgroundSessionAdmission = Symbol('postgres-background-session-admission');
const writeLockContext = new AsyncLocalStorage();

async function withPostgresWriteLock(database, scope, operation, options = {}) {
  if (writeLockContext.getStore() === scope) {
    options.signal?.throwIfAborted();
    return operation();
  }
  const wait = scope.writeLockTail;
  let releaseTurn;
  scope.writeLockTail = new Promise(resolve => { releaseTurn = resolve; });
  try {
    await wait;
    options.signal?.throwIfAborted();
    await acquirePostgresWriteLock(database, options);
    scope.writeLockDepth += 1;
    let result, operationError, operationFailed = false;
    try { result = await writeLockContext.run(scope, () => operation()); }
    catch (error) { operationError = error; operationFailed = true; }
    finally { scope.writeLockDepth -= 1; }
    try { await releasePostgresWriteLock(database); }
    catch (releaseError) {
      database.discardConnection(releaseError);
      if (operationFailed) {
        throw operationFailure([operationError, releaseError], 'PostgreSQL write and lock release failed.');
      }
      throw releaseError;
    }
    if (operationFailed) throw operationError;
    return result;
  } finally { releaseTurn(); }
}

export class DomainStore {
  #postgresBackgroundTail = Promise.resolve();
  #context = new AsyncLocalStorage();
  #userAdministration = new AsyncLocalStorage();
  #activePostgres = new Set();
  #closing = false;
  #closePromise;

  constructor(database) {
    if (!database || database.dialect !== 'postgres' || typeof database.withConnection !== 'function') {
      throw new TypeError('A pooled PostgreSQL database is required.');
    }
    this.database = database;
  }

  run(operation, {
    signal,
    readOnly = false,
    isolation = 'read-committed',
    lockTimeoutMs,
    [backgroundSessionAdmission]: backgroundJob,
    [postgresOperationAdmission]: admitted = false
  } = {}) {
    const inherited = this.#context.getStore();
    if (inherited?.active) {
      // Reentrant work must see the surrounding transaction and its session.
      // A caller that owns an idle session can start a new phase with transaction().
      return Promise.resolve().then(() => {
        signal?.throwIfAborted();
        return operation(inherited.database);
      });
    }
    if (this.#closing && !admitted && !this.#userAdministration.getStore()?.active) return Promise.reject(new Error('Database store is closing'));
    let withConnection = this.database.withConnection;
    if (admitted === childAdmission) withConnection = this.database.withChildConnection;
    if (backgroundJob) withConnection = operation => this.database.withBackgroundConnection(operation, backgroundJob);
    const start = () => withConnection.call(this.database, database => {
      signal?.throwIfAborted();
      let finishScope;
      const finished = new Promise(resolve => { finishScope = resolve; });
      const scope = { active: true, transaction: false, writeLockDepth: 0, writeLockTail: Promise.resolve(), database, finished };
      return this.#context.run(scope, async () => {
        try {
          if (readOnly) {
            scope.transaction = true;
            try {
              return await database.transaction(operation, {
                readOnly: true,
                isolation,
                signal,
                lockTimeoutMs
              });
            } finally { scope.transaction = false; }
          }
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

  transaction(operation, options = {}) {
    return this.run(async (database) => {
      const scope = this.#context.getStore();
      if (scope.transaction) throw new Error('Nested domain transactions are not supported.');
      if (options.readOnly === true) {
        scope.transaction = true;
        try { return await database.transaction(operation, options); }
        finally { scope.transaction = false; }
      }
      return await withPostgresWriteLock(database, scope, async () => {
        if (scope.transaction) throw new Error('Nested domain transactions are not supported.');
        scope.transaction = true;
        try { return await database.transaction(operation, options); }
        finally { scope.transaction = false; }
      }, options);
    }, { signal: options.signal });
  }

  // Some native save flows intentionally span more than one database
  // transaction. Keep those phases on one connection under the same
  // cross-process PostgreSQL writer lock so another runtime cannot interleave.
  serializeWrites(operation, options = {}) {
    return this.run(database => withPostgresWriteLock(database, this.#context.getStore(),
      () => operation(database), options), { signal: options.signal });
  }

  // Persistence helpers may be used either as top-level operations or from a
  // service that already owns the complete multi-phase writer boundary. Avoid
  // claiming a second boundary in the latter case while retaining standalone
  // cross-process serialization for PostgreSQL.
  ensureSerializedWrites(operation, options = {}) {
    const scope = this.#context.getStore();
    if (scope?.active && writeLockContext.getStore() === scope) {
      return Promise.resolve().then(() => {
        options.signal?.throwIfAborted();
        return operation(scope.database);
      });
    }
    return this.serializeWrites(operation, options);
  }

  // Background work must join the connection queue, not inherit an active
  // request's reentrant scope and run concurrently with that request.
  enqueue(operation, options = {}) {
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
  runDetached(operation) {
    return this.#userAdministration.exit(() => this.#context.exit(() => this.database.runDetached(operation)));
  }

  // Jobs that own temporary tables need one session through external I/O.
  // Leave the ordinary and awaited-child pools available while they wait.
  runBackgroundSession(job, operation, { signal } = {}) {
    if (this.#closing) return Promise.reject(new Error('Database store is closing'));
    return this.runDetached(() => this.run(operation, { signal, [postgresOperationAdmission]: true, [backgroundSessionAdmission]: job }));
  }

  // User deletion spans token revocation, session shutdown and playlist writes.
  // Serialize eligibility changes across runtimes without holding the writer
  // lock or an ordinary connection needed by any of those operations.
  serializeUserAdministration(operation) {
    if (this.#userAdministration.getStore()?.active) return Promise.resolve().then(operation);
    const caller = this.#context.getStore();
    if (caller?.active && (caller.transaction || caller.writeLockDepth > 0 || writeLockContext.getStore() === caller)) {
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
  runChild(operation) {
    const parent = this.#context.getStore();
    if (!parent?.active || parent.transaction || parent.writeLockDepth > 0) {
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
