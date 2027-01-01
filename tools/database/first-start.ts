import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { directory, exists, fileHash, inventory } from '../../src/migration/emby/files.js';
import { inspectInstanceConfiguration } from '../../src/configuration.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { handoffDirectory, offlineHandoff } from '../../src/migration/offline-handoff.js';
import { publishProductionTarget, readProductionTarget, resolveProductionEnvironment, verifyProductionDatabaseContract } from '../../src/production-target.js';
import type { ProductionEnvironment } from '../../src/production-target.js';
import { prepareInstance } from './prepare-instance.ts';
import { readExplicitPostgresUrl } from './cli-common.ts';
import { validFolder } from './handoff-schema.ts';
import { grantPreferences } from './handoff-preferences.ts';

function applicationData(env: ProductionEnvironment) {
  if (env.MEDIAMANAGER_DATA_DIR !== undefined) return env.MEDIAMANAGER_DATA_DIR;
  const home = homedir();
  if (process.platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(home, 'AppData/Local'), 'MediaManager');
  if (process.platform === 'darwin') return path.join(home, 'Library/Application Support/MediaManager');
  return path.join(env.XDG_DATA_HOME || path.join(home, '.local/share'), 'mediamanager');
}

export function managedSelector(input: ProductionEnvironment) {
  if (['MEDIAMANAGER_TARGET', 'MEDIAMANAGER_INSTANCE', 'MEDIAMANAGER_POSTGRES_SCHEMA', 'MEDIAMANAGER_STORAGE']
    .some(name => input[name] !== undefined)) return;
  return path.join(applicationData(input), 'current.json');
}

const sourceHint = '.mediamanager-setup-source.json';

// Keep only the reviewed workspace child name, never an arbitrary path,
// credential, or schema from a return receipt. Discovery is a suggestion
// and the normal stopped-source and volume checks still apply.
async function setupSelection(env: ProductionEnvironment, base: string, target: string) {
  const selected = await resolveProductionEnvironment({ ...env, MEDIAMANAGER_TARGET: target });
  const instance = selected.MEDIAMANAGER_INSTANCE!;
  if (path.dirname(instance) !== base || !/^setup-[a-f0-9]{24}$/u.test(path.basename(instance))) return selected;
  const file = path.join(instance, 'config', sourceHint);
  if (!await exists(file)) return selected;
  if (!(await lstat(file)).isFile() || await realpath(file) !== file) throw new Error('Invalid setup source hint.');
  const { direction, folder } = JSON.parse(await readFile(file, 'utf8'));
  if (!['to-emby', 'to-jellyfin'].includes(direction) || !validFolder(folder)) throw new Error('Invalid setup source hint.');
  const emby = direction === 'to-emby';
  const name = emby ? 'MEDIAMANAGER_MIGRATION_EMBY' : 'MEDIAMANAGER_MIGRATION_JELLYFIN';
  if (selected[name] && selected[name] !== 'auto') return selected;
  const workspace = selected.MEDIAMANAGER_MIGRATION_WORKSPACE || base;
  const source = path.join(workspace, folder, ...emby ? [] : ['instance']);
  return { ...selected, [name]: source };
}

// Check the local HTTP port before creating a database or instance. The
// actual listener still binds exclusively and handles a later conflict.
async function checkPort(port: number) {
  const socket = createServer(connection => connection.destroy());
  await new Promise<void>((resolve, reject) => {
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES')
        reject(new Error('Cannot open HTTP port ' + port + '. Check for an existing server or set MEDIAMANAGER_HTTP_PORT to a free port and restart. No instance was created.'));
      else reject(error);
    });
    socket.listen({ host: '127.0.0.1', port, exclusive: true }, () => socket.close(error => error ? reject(error) : resolve()));
  });
}

// Only the command-line application owns first use. A caller selecting
// an instance or target always gets the normal strict production checks.
export async function serverSelection(input: ProductionEnvironment, afterHandoff = false) {
  if (afterHandoff && !managedSelector(input)) throw new Error('Setup after handoff requires a managed installation.');
  const env = await resolveProductionEnvironment(input);
  if (['MEDIAMANAGER_INSTANCE', 'MEDIAMANAGER_POSTGRES_SCHEMA', 'MEDIAMANAGER_STORAGE']
    .some(name => env[name] !== undefined)) return env;
  if (!env.MEDIAMANAGER_POSTGRES?.trim()) throw new Error(
    'Set MEDIAMANAGER_POSTGRES to the PostgreSQL connection URL in the server environment and restart. First setup needs a database role that can create a schema. Keep the same database when restarting.');
  const location = applicationData(env);
  if (!path.isAbsolute(location) || location.startsWith('\\\\') || path.resolve(location) === path.parse(location).root)
    throw new Error('Use an absolute local MediaManager data directory.');
  const port = env.MEDIAMANAGER_HTTP_PORT ?? '8096';
  await mkdir(location, { recursive: true, mode: 0o700 });
  const base = await directory(location);
  const target = path.join(base, 'current.json');
  const instance = path.join(base, 'server');
  if (await exists(target)) {
    if (!(await lstat(target)).isFile() || await realpath(target) !== target) throw new Error('Invalid MediaManager target file.');
    if (!afterHandoff) return setupSelection(env, base, target);
    return (await stageHandoffSetup(env, base)).publish();
  }
  if (afterHandoff) throw new Error('No managed handoff found. Start normally for a new installation.');
  // An import need not keep the original "server" directory. Its previous
  // selector, or the seed from a reinstall, may be the only remaining clue.
  const retained = (await readdir(base)).some(name =>
    /^(?:setup-[a-f0-9]{24}|\.setup-[a-f0-9]{24}-[a-f0-9]{64}\.json|previous-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json)$/iu.test(name));
  if (retained || await exists(instance) || await exists(path.join(base, 'setup-resume.json')) ||
      await exists(path.join(base, 'config/system.xml')) && await exists(path.join(base, 'data/data/device.txt')))
    throw new Error('Found server data without current.json. Keep the server folder and database together. Restore the matching current.json with npm run target:publish or set MEDIAMANAGER_DATA_DIR to a separate empty directory for a new installation.');
  await checkSetupPort(port);
  const schema = await createSetup(env, instance, port);
  await publishProductionTarget(target, { instancePath: instance, postgresSchema: schema,
    storageConfigurationPath: null, postgresUrlEnvironment: 'MEDIAMANAGER_POSTGRES' }, { environment: env });
  return setupSelection(env, base, target);
}

async function checkSetupPort(port: string) {
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)
    throw new Error('Invalid MEDIAMANAGER_HTTP_PORT. Choose a free port from 1 to 65535. The default is 8096.');
  await checkPort(Number(port));
}

// A failed seed is deliberately kept for recovery. Reject a bad connection,
// replica or insufficient role before allocating that first on-disk identity.
async function checkSetupDatabase(env: ProductionEnvironment) {
  let allowed: boolean;
  try {
    const connectionString = readExplicitPostgresUrl({ '--postgres-url-env': 'MEDIAMANAGER_POSTGRES' }, env);
    const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10000, statement_timeout: 10000 });
    try {
      await client.connect();
      const { rows } = await client.query<{ allowed: boolean }>(
        "SELECT pg_catalog.has_database_privilege(pg_catalog.current_database(), 'CREATE') " +
        "AND pg_catalog.current_setting('transaction_read_only') = 'off' AS allowed");
      allowed = rows[0]?.allowed === true;
    } finally { await client.end(); }
  } catch {
    // URL parsing and driver errors can contain the connection string.
    throw new Error('Cannot connect to PostgreSQL for setup. Check MEDIAMANAGER_POSTGRES, the database name, access and credentials, then restart. No instance was created.');
  }
  if (!allowed) throw new Error('Setup needs a writable PostgreSQL database and a role with CREATE permission. Check MEDIAMANAGER_POSTGRES and restart. No instance was created.');
}

async function createSetup(env: ProductionEnvironment, instance: string, port: string) {
  await checkSetupDatabase(env);
  const schema = 'media_' + randomUUID().replaceAll('-', '');
  const result = await prepareInstance(['--new', instance, '--port', port,
    '--schema', schema, '--postgres-url-env', 'MEDIAMANAGER_POSTGRES'], env);
  if (!result.verified || result.schema !== schema || result.instancePath !== instance) throw new Error('First start failed verification.');
  return schema;
}

// Only an explicit local reinstall may consume this single-use selector.
// The name binds the verified empty seed to its original selector and
// handoff receipt. An interrupted or previously used directory is not enough.
export async function stageHandoffSetup(env: ProductionEnvironment, base: string) {
  const target = path.join(base, 'current.json');
  if (managedSelector(env) !== target || !env.MEDIAMANAGER_POSTGRES) throw new Error('A managed installation is required.');
  const port = env.MEDIAMANAGER_HTTP_PORT ?? '8096';
  const old = await readFile(target, 'utf8');
  const selected = await resolveProductionEnvironment({ ...env, MEDIAMANAGER_TARGET: target });
  const source = await directory(selected.MEDIAMANAGER_INSTANCE!);
  const saved = await offlineHandoff(source);
  if (!saved || typeof saved.status.id !== 'string' || !saved.status.id ||
    (saved.status.receipt as { handedOff?: unknown })?.handedOff !== true || old !== await readFile(target, 'utf8'))
    throw new Error('A completed offline handoff is required before reopening setup.');
  const previous = path.join(source, handoffDirectory, 'previous-target.json');
  const { direction, receipt } = saved.status;
  const output = (receipt as { output?: unknown }).output;
  const workspace = env.MEDIAMANAGER_MIGRATION_WORKSPACE || base;
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const key = 'setup-' + digest(saved.status.id).slice(0, 24);
  const instance = path.join(base, key);
  const changed = () => new Error('The handoff or prepared setup changed. Keep both instances and inspect the previous target and setup folder.');
  const checkpoint = async (schema: string) => {
    if (await directory(instance) !== instance) throw changed();
    const root = await lstat(instance, { bigint: true });
    const generation = digest(JSON.stringify([old, saved, workspace, port, schema, String(root.dev), String(root.ino), await inventory(instance)]));
    return path.join(base, '.' + key + '-' + generation + '.json');
  };
  await checkSetupPort(port);
  const candidates = (await readdir(base)).filter(name => name.startsWith('.' + key + '-') && name.endsWith('.json'));
  let staged: string;
  if (!await exists(instance)) {
    if (candidates.length || await exists(previous)) throw changed();
    // Concurrent callers compete for the same exclusive mkdir.
    const schema = await createSetup(env, instance, port);
    if (typeof output === 'string' && path.isAbsolute(output)) {
      const emby = direction === 'to-emby';
      const folder = path.relative(workspace, emby ? output : path.dirname(output));
      if (validFolder(folder) && (emby || path.basename(output) === 'instance'))
        await writeFile(path.join(instance, 'config', sourceHint), JSON.stringify({ direction, folder }),
          { mode: 0o600, flag: 'wx', flush: true });
    }
    staged = await checkpoint(schema);
    await publishProductionTarget(staged, { instancePath: instance, postgresSchema: schema,
      storageConfigurationPath: null, postgresUrlEnvironment: 'MEDIAMANAGER_POSTGRES' }, { environment: env });
  } else {
    if (candidates.length !== 1) throw changed();
    staged = path.join(base, candidates[0]);
  }
  const state = await lstat(staged);
  if (!state.isFile() || state.size > 65536 || await realpath(staged) !== staged || process.platform !== 'win32' && (state.mode & 0o077))
    throw changed();
  const hash = await fileHash(staged);
  const next = await readProductionTarget(staged);
  if (next.instancePath !== instance || next.storageConfigurationPath !== null || next.postgresUrlEnvironment !== 'MEDIAMANAGER_POSTGRES'
    || !/^media_[a-f0-9]{32}$/u.test(next.postgresSchema) || next.postgresSchema === selected.MEDIAMANAGER_POSTGRES_SCHEMA) throw changed();
  const verify = async () => {
    if (!(await lstat(target)).isFile() || await realpath(target) !== target || old !== await readFile(target, 'utf8') ||
      JSON.stringify(saved) !== JSON.stringify(await offlineHandoff(source)) || staged !== await checkpoint(next.postgresSchema) ||
      !(await lstat(staged)).isFile() || await realpath(staged) !== staged || await fileHash(staged) !== hash) throw changed();
  };
  await verify();
  if (!await exists(previous)) await writeFile(previous, old, { mode: 0o600, flag: 'wx', flush: true });
  const connectionString = env.MEDIAMANAGER_POSTGRES;
  return { async publish() {
    const settings = await inspectInstanceConfiguration(instance);
    if (settings.configuration.IsStartupWizardCompleted || Number(settings.networkConfiguration?.InternalHttpPort) !== Number(port))
      throw changed();
    const db = await PostgresDatabase.open({ connectionString, schema: next.postgresSchema, deferRuntimeSchemaInitialization: true });
    try {
      const contract = await verifyProductionDatabaseContract(db, settings.serverId);
      if (contract.mounts.length || (await db.rows('Users', { columns: ['Id'], limit: 1 })).length) throw changed();
      if (saved.preferences) await grantPreferences(db, selected.MEDIAMANAGER_POSTGRES_SCHEMA!, saved.preferences);
    } finally { await db.close(); }
    await verify();
    if (!(await lstat(previous)).isFile() || await realpath(previous) !== previous || await readFile(previous, 'utf8') !== old)
      throw changed();
    await rename(staged, target);
    return setupSelection(env, base, target);
  } };
}
