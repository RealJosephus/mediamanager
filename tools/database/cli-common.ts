import { DatabaseSync, backup as backupSqlite } from 'node:sqlite';
import { lstat, mkdtemp, open, rm } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const databaseCliExitCodes = Object.freeze({
  success: 0,
  unexpected: 1,
  usage: 2,
  input: 3,
  compatibility: 4,
  postgres: 5,
  operation: 6,
  receiverSpace: 7,
});

type ExitCode = (typeof databaseCliExitCodes)[keyof typeof databaseCliExitCodes];
type Options = Record<string, string | undefined>;
type Output = { write(text: string): unknown };

export function errorMessage(error: unknown) {
  return typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
    ? error.message : String(error);
}

export class DatabaseCliError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;
  constructor(code: string, message: string, { exitCode = databaseCliExitCodes.unexpected, cause }: { exitCode?: ExitCode; cause?: unknown } = {}) {
    super(message, { cause });
    this.name = 'DatabaseCliError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

export function cliError(code: string, message: string, exitCode?: ExitCode, cause?: unknown) {
  return new DatabaseCliError(code, message, { exitCode, cause });
}

export function parseNamedOptions<const Key extends string>(argv: readonly string[], specification: {
  required: readonly Key[]; optional?: readonly string[];
}): Options & Record<Key, string>;
export function parseNamedOptions(argv: readonly string[], specification?: { required?: readonly string[]; optional?: readonly string[] }): Options;
export function parseNamedOptions(argv: readonly string[], { required = [], optional = [] }: { required?: readonly string[]; optional?: readonly string[] } = {}) {
  if (!Array.isArray(argv) || !required.every(name => typeof name === 'string')
    || !optional.every(name => typeof name === 'string')) {
    throw new TypeError('Invalid CLI option specification');
  }
  const allowed = new Set([...required, ...optional]);
  if (allowed.size !== required.length + optional.length) throw new TypeError('Duplicate CLI option specification');
  const options: Options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index], value = argv[index + 1];
    if (!allowed.has(name)) {
      throw cliError('USAGE_UNKNOWN_OPTION', `Unknown option: ${String(name)}`, databaseCliExitCodes.usage);
    }
    if (Object.hasOwn(options, name)) {
      throw cliError('USAGE_DUPLICATE_OPTION', `Option may be specified only once: ${name}`, databaseCliExitCodes.usage);
    }
    if (typeof value !== 'string' || !value || value.startsWith('--') || /[\r\n\0]/u.test(value)) {
      throw cliError('USAGE_MISSING_VALUE', `Option requires one non-empty value: ${name}`, databaseCliExitCodes.usage);
    }
    options[name] = value;
  }
  for (const name of required) if (!Object.hasOwn(options, name)) {
    throw cliError('USAGE_MISSING_OPTION', `Required option is missing: ${name}`, databaseCliExitCodes.usage);
  }
  return options;
}

export function readExplicitPostgresUrl(options: Options, environment = process.env) {
  const direct = options['--postgres-url'];
  const environmentName = options['--postgres-url-env'];
  if (Boolean(direct) === Boolean(environmentName)) {
    throw cliError('USAGE_POSTGRES_URL', 'Specify exactly one of --postgres-url or --postgres-url-env.', databaseCliExitCodes.usage);
  }
  if (environmentName && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(environmentName)) {
    throw cliError('INPUT_POSTGRES_ENV_NAME', '--postgres-url-env must name one environment variable.', databaseCliExitCodes.input);
  }
  const value = direct ?? (environmentName ? environment[environmentName] : undefined);
  if (typeof value !== 'string' || !value || /[\r\n\0]/u.test(value)) {
    throw cliError('INPUT_POSTGRES_URL', 'The explicit PostgreSQL URL is missing or invalid.', databaseCliExitCodes.input);
  }
  let parsed;
  try { parsed = new URL(value); }
  catch (cause) {
    throw cliError('INPUT_POSTGRES_URL', 'The explicit PostgreSQL URL is invalid.', databaseCliExitCodes.input, cause);
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || parsed.hash
    || !parsed.pathname || parsed.pathname === '/') {
    throw cliError('INPUT_POSTGRES_URL', 'The explicit PostgreSQL URL must use postgres:// or postgresql:// and name a database.', databaseCliExitCodes.input);
  }
  return value;
}

export function readExplicitPostgresSchema(options: Options) {
  const value = options['--schema'];
  if (typeof value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,39}$/u.test(value)) {
    throw cliError('INPUT_POSTGRES_SCHEMA', '--schema must be an explicit PostgreSQL identifier of at most 40 ASCII characters.', databaseCliExitCodes.input);
  }
  return value;
}

function sameGeneration(left: BigIntStats, right: BigIntStats) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function sameFile(left: BigIntStats, right: BigIntStats) {
  return left.dev === right.dev && left.ino === right.ino;
}

export async function assertRegularInputFile(filename: string, label: string) {
  const resolved = path.resolve(filename);
  let metadata;
  try { metadata = await lstat(resolved, { bigint: true }); }
  catch (cause) {
    throw cliError('INPUT_FILE_UNAVAILABLE', `${label} is unavailable.`, databaseCliExitCodes.input, cause);
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw cliError('INPUT_FILE_TYPE', `${label} must be a regular file and not a symbolic link.`, databaseCliExitCodes.input);
  }
  return resolved;
}

async function assertSameRegularFile(filename: string, expected: BigIntStats, label: string, { generation = false } = {}) {
  let actual;
  try { actual = await lstat(filename, { bigint: true }); }
  catch (cause) { throw new Error(`${label} is unavailable.`, { cause }); }
  if (!actual.isFile() || actual.isSymbolicLink()) throw new Error(`${label} is no longer a regular file.`);
  if (!(generation ? sameGeneration(actual, expected) : sameFile(actual, expected))) {
    throw new Error(`${label} changed identity or contents.`);
  }
  return actual;
}

export class SqliteRecoveryRequired extends Error {}

/** Opening a hot rollback journal can recover the original. A review only
 * inspects directory entries. Never open or unlink recovery files. */
export async function inspectStoppedSqlite(filename: string, expected?: BigIntStats) {
  const source = await assertRegularInputFile(filename, 'Stopped SQLite database');
  const before = await lstat(source, { bigint: true });
  if (before.nlink !== 1n || !before.size) throw new Error('Use a nonempty local SQLite database with no hard links.');
  if (expected && !sameGeneration(expected, before)) throw new Error('Stopped SQLite database changed before reservation.');
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const sidecar = await lstat(source + suffix).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (sidecar) throw new SqliteRecoveryRequired('SQLite sidecar present (' + suffix + '). Stop Jellyfin cleanly or migrate an isolated copy. Never delete recovery files.');
  }
  return { source, before };
}

/** Keep a clean, stopped local SQLite database reserved until all transfer checks finish. */
export async function reserveStoppedSqlite(filename: string,
  { whileLocked, expected, checkLayout }: { whileLocked?: () => unknown; expected?: BigIntStats;
    checkLayout?: (database: DatabaseSync) => void } = {}) {
  const { source, before } = await inspectStoppedSqlite(filename, expected);
  const lock = new DatabaseSync(source, { allowExtension: false });
  let closed = false;
  const assertUnchanged = async () => {
    if (closed) throw new Error('The SQLite write reservation has expired.');
    await assertSameRegularFile(source, before, 'Stopped SQLite database', { generation: true });
  };
  const close = async () => {
    if (closed) return;
    try { await assertUnchanged(); }
    finally {
      closed = true;
      try { if (lock.isTransaction) lock.exec('ROLLBACK'); }
      finally { lock.close(); }
    }
  };
  try {
    lock.exec('PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 0; BEGIN IMMEDIATE; PRAGMA query_only = ON');
    checkLayout?.(lock);
    await assertUnchanged();
    if (whileLocked) await whileLocked();
    await assertUnchanged();
    // On POSIX, closing even an unrelated file descriptor for this inode
    // releases the process's locks. All reads under the barrier use SQLite.
    async function copyTo(destination: string) {
      await assertUnchanged();
      const empty = await open(destination, 'wx', 0o600);
      await empty.close();
      const reader = new DatabaseSync(source, { readOnly: true, allowExtension: false });
      try { await backupSqlite(reader, destination); }
      finally { reader.close(); }
      await assertUnchanged();
    }
    return { filename: source, assertUnchanged, close, copyTo };
  } catch (error) {
    try { await close(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], 'Unable to reserve and release the SQLite database.'); }
    throw error;
  }
}

/** Hold SQLite's write reservation while making a private online-backup snapshot. */
export async function createLockedSqliteSnapshot(filename: string, {
  busyTimeoutMs = 10_000,
  backupDatabase = backupSqlite,
  temporaryRoot = os.tmpdir(),
  whileLocked,
}: {
  busyTimeoutMs?: number;
  backupDatabase?: (reader: DatabaseSync, destination: string) => unknown;
  temporaryRoot?: string;
  whileLocked?: () => unknown;
} = {}) {
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new TypeError('busyTimeoutMs must be a non-negative integer');
  }
  if (typeof backupDatabase !== 'function') throw new TypeError('backupDatabase must be a function');
  if (typeof temporaryRoot !== 'string' || !temporaryRoot) throw new TypeError('temporaryRoot must be a path');
  const source = await assertRegularInputFile(filename, 'SQLite source');
  const sourceIdentity = await lstat(source, { bigint: true });
  const directory = await mkdtemp(path.join(path.resolve(temporaryRoot), 'mediamanager-sqlite-import-'));
  const snapshotFilename = path.join(directory, 'jellyfin.db');
  let barrier: DatabaseSync | undefined, reader: DatabaseSync | undefined, transaction = false, operationError: unknown;
  try {
    barrier = new DatabaseSync(source, { enableForeignKeyConstraints: true });
    barrier.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    try {
      barrier.exec('BEGIN IMMEDIATE');
      transaction = true;
    } catch (cause) {
      throw new Error('The SQLite source write barrier could not be acquired; retry from storage that permits a write-reserved migration snapshot.', { cause });
    }
    await assertSameRegularFile(source, sourceIdentity, 'SQLite source');
    // Two-phase lock ordering: acquire any nested companion write barriers
    // BEFORE performing main backup I/O so all databases snapshot one quiescent point.
    if (whileLocked) await whileLocked();
    await assertSameRegularFile(source, sourceIdentity, 'SQLite source');
    reader = new DatabaseSync(source, { readOnly: true, enableForeignKeyConstraints: true });
    await backupDatabase(reader, snapshotFilename);
    reader.close();
    reader = undefined;
    await assertSameRegularFile(source, sourceIdentity, 'SQLite source');
    barrier.exec('ROLLBACK');
    transaction = false;
    barrier.close();
    barrier = undefined;
    const snapshotIdentity = await lstat(snapshotFilename, { bigint: true });
    let closed = false;
    return Object.freeze({
      filename: snapshotFilename,
      source,
      async assertUnchanged() {
        if (closed) throw new Error('The private SQLite import snapshot has already been released.');
        return assertSameRegularFile(snapshotFilename, snapshotIdentity,
          'Private SQLite import snapshot', { generation: true });
      },
      async close() {
        if (closed) return;
        closed = true;
        let integrityError, removalError;
        try {
          await assertSameRegularFile(snapshotFilename, snapshotIdentity,
            'Private SQLite import snapshot', { generation: true });
        } catch (error) { integrityError = error; }
        try { await rm(directory, { recursive: true, force: true }); }
        catch (error) { removalError = error; }
        if (integrityError && removalError) {
          throw new AggregateError([integrityError, removalError],
            'The private SQLite import snapshot changed and could not be removed completely', { cause: integrityError });
        }
        if (integrityError) throw integrityError;
        if (removalError) throw removalError;
      },
    });
  } catch (error) { operationError = error; }
  const cleanupErrors = [];
  if (reader) {
    try { reader.close(); }
    catch (error) { cleanupErrors.push(error); }
  }
  if (transaction && barrier) {
    try { barrier.exec('ROLLBACK'); }
    catch (error) { cleanupErrors.push(error); }
  }
  if (barrier) {
    try { barrier.close(); }
    catch (error) { cleanupErrors.push(error); }
  }
  try { await rm(directory, { recursive: true, force: true }); }
  catch (error) { cleanupErrors.push(error); }
  if (cleanupErrors.length) {
    throw new AggregateError([operationError, ...cleanupErrors],
      'SQLite source snapshot creation and cleanup both failed', { cause: operationError });
  }
  throw operationError;
}

export async function readStableJsonFile<T>(filename: string, label: string, canonicalize: (value: unknown) => T) {
  const resolved = await assertRegularInputFile(filename, label);
  let handle;
  try {
    const named = await lstat(resolved, { bigint: true });
    handle = await open(resolved, 'r');
    const opened = await handle.stat({ bigint: true });
    if (!sameGeneration(named, opened)) throw new Error(`${label} changed identity before it was read.`);
    const text = await handle.readFile('utf8');
    const completed = await handle.stat({ bigint: true });
    const finalNamed = await lstat(resolved, { bigint: true });
    if (!sameGeneration(opened, completed) || !sameGeneration(completed, finalNamed)) {
      throw new Error(`${label} changed while it was being read.`);
    }
    let parsed: unknown;
    try { parsed = JSON.parse(text); }
    catch (cause) { throw new Error(`${label} is not valid JSON.`, { cause }); }
    try { return { filename: resolved, value: canonicalize(parsed) }; }
    catch (cause) { throw new Error(`${label} is invalid: ${errorMessage(cause)}`, { cause }); }
  } catch (cause) {
    throw cliError('INPUT_JSON_INVALID', errorMessage(cause), databaseCliExitCodes.input, cause);
  } finally { await handle?.close(); }
}

export async function closeResources(resources: Iterable<{ close(): unknown } | null | undefined>) {
  const failures = [];
  for (const resource of resources) if (resource) {
    try { await resource.close(); }
    catch (error) { failures.push(error); }
  }
  return failures;
}

export function combineOperationAndCleanupError(operationError: (Error & { code?: string; exitCode?: ExitCode }) | undefined,
  cleanupErrors: readonly unknown[], fallbackCode: string) {
  if (!cleanupErrors.length) return operationError;
  const cleanupMessage = cleanupErrors.map(errorMessage).join('; ');
  if (operationError) {
    return cliError(operationError.code ?? fallbackCode,
      `${operationError.message} Resource cleanup also failed: ${cleanupMessage}`,
      operationError.exitCode ?? databaseCliExitCodes.operation,
      new AggregateError([operationError, ...cleanupErrors], operationError.message));
  }
  return cliError(fallbackCode, `Resource cleanup failed: ${cleanupMessage}`,
    databaseCliExitCodes.operation, new AggregateError(cleanupErrors, cleanupMessage));
}

export function collectConnectionSecrets(argv: readonly string[], environment: NodeJS.ProcessEnv | undefined, explicitSecrets: readonly string[] = []) {
  const secrets = new Set<string>();
  const addSecret = (value: unknown) => {
    if (typeof value !== 'string' || !value) return;
    secrets.add(value);
    try {
      const parsed = new URL(value);
      if (parsed.password) {
        secrets.add(parsed.password);
        try { secrets.add(decodeURIComponent(parsed.password)); } catch {}
      }
      for (const [k, v] of parsed.searchParams.entries()) {
        if (k.toLowerCase() === 'password' && v) {
          secrets.add(v);
          try { secrets.add(encodeURIComponent(v)); } catch {}
        }
      }
    } catch {}
    for (const match of value.matchAll(/\bpassword\s*=\s*(?:'((?:\\.|[^'])*)'|"((?:\\.|[^"])*)"|([^\s;]+))/giu)) {
      const raw = match[1] ?? match[2] ?? match[3];
      if (raw) {
        secrets.add(raw);
        const unescaped = raw.replace(/\\(.)/gu, '$1');
        if (unescaped && unescaped !== raw) secrets.add(unescaped);
      }
    }
  };
  for (const secret of explicitSecrets) addSecret(secret);
  if (Array.isArray(argv)) {
    for (let index = 0; index < argv.length - 1; index++) {
      if (argv[index] === '--postgres-url') addSecret(argv[index + 1]);
      else if ((argv[index] === '--postgres-url-env' || argv[index] === '--admin-password-env') && environment) {
        addSecret(environment[argv[index + 1]]);
      }
    }
  }
  if (environment) {
    for (const key of ['PGPASSWORD', 'MEDIAMANAGER_POSTGRES', 'MEDIAMANAGER_TEST_POSTGRES']) addSecret(environment[key]);
  }
  return [...secrets].sort((left, right) => right.length - left.length);
}

export function redactMessage(value: unknown, secrets: readonly string[] = []) {
  let text = String(value);
  for (const secret of [...secrets].sort((left, right) => String(right).length - String(left).length)) {
    if (typeof secret === 'string' && secret.length > 0) text = text.replaceAll(secret, '[REDACTED]');
  }
  text = text
    .replace(/\bpostgres(?:ql)?:\/\/[^\s"']+/giu, 'postgresql://[REDACTED]')
    .replace(/\b(password\s*=\s*)(?:'(?:\\.|[^'])*'|"(?:\\.|[^"])*"|[^\s;]+)/giu, '$1[REDACTED]');
  return text;
}

export function writeJsonLine(stream: Output, value: unknown) {
  stream.write(`${JSON.stringify(value, (_, entry) => typeof entry === 'bigint' ? entry.toString() : entry)}\n`);
}

export async function runDatabaseCli({ argv, usage, operation, stdout = process.stdout, stderr = process.stderr, environment = process.env, secrets = [] }: {
  argv: string[]; usage: string; operation: (argv: string[]) => unknown;
  stdout?: Output; stderr?: Output; environment?: NodeJS.ProcessEnv; secrets?: readonly string[];
}) {
  if (argv.length === 1 && argv[0] === '--help') {
    stdout.write(`${usage.trim()}\n`);
    return databaseCliExitCodes.success;
  }
  try {
    writeJsonLine(stdout, await operation(argv));
    return databaseCliExitCodes.success;
  } catch (error) {
    const normalized = error instanceof DatabaseCliError ? error
      : cliError('UNEXPECTED_FAILURE', errorMessage(error), databaseCliExitCodes.unexpected, error);
    const resolvedSecrets = collectConnectionSecrets(argv, environment, secrets);
    writeJsonLine(stderr, {
      ok: false,
      error: { code: normalized.code, message: redactMessage(normalized.message, resolvedSecrets) },
    });
    return normalized.exitCode;
  }
}
