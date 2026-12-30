import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { directory, exists } from '../../src/migration/emby/files.js';
import { handoffDirectory, offlineHandoff } from '../../src/migration/offline-handoff.js';
import { publishProductionTarget, resolveProductionEnvironment } from '../../src/production-target.js';
import type { ProductionEnvironment } from '../../src/production-target.js';
import { prepareInstance } from './prepare-instance.ts';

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

function validFolder(value: unknown): value is string {
  return typeof value === 'string' && /^[\p{Letter}\p{Number}](?:[\p{Letter}\p{Number} _-]{0,62}[\p{Letter}\p{Number}_-])?$/u.test(value);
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
  let instance = path.join(base, 'server');
  let old: string | undefined, previous: string | undefined;
  let hint: { direction: string; folder: string } | undefined;
  if (await exists(target)) {
    if (!(await lstat(target)).isFile() || await realpath(target) !== target) throw new Error('Invalid MediaManager target file.');
    if (!afterHandoff) return setupSelection(env, base, target);
    // This is an explicit, local installer action. An ordinary restart must
    // never expose a fresh unclaimed wizard or open the stopped database.
    old = await readFile(target, 'utf8');
    const selected = await resolveProductionEnvironment({ ...env, MEDIAMANAGER_TARGET: target });
    const source = await directory(selected.MEDIAMANAGER_INSTANCE!);
    const saved = await offlineHandoff(source);
    if (!saved || typeof saved.status.id !== 'string' || !saved.status.id ||
      (saved.status.receipt as { handedOff?: unknown })?.handedOff !== true || old !== await readFile(target, 'utf8'))
      throw new Error('A completed offline handoff is required before reopening setup.');
    previous = path.join(source, handoffDirectory, 'previous-target.json');
    const { direction, receipt } = saved.status;
    const output = (receipt as { output?: unknown }).output;
    if (typeof output === 'string' && path.isAbsolute(output)) {
      const workspace = env.MEDIAMANAGER_MIGRATION_WORKSPACE || base;
      const emby = direction === 'to-emby';
      const folder = path.relative(workspace, emby ? output : path.dirname(output));
      if (validFolder(folder) && (emby || path.basename(output) === 'instance')) hint = { direction, folder };
    }
    // Concurrent callers of this same receipt must compete for one mkdir.
    const key = createHash('sha256').update(saved.status.id).digest('hex').slice(0, 24);
    instance = path.join(base, 'setup-' + key);
    if (await exists(instance) || await exists(previous))
      throw new Error('Setup after handoff already started. Inspect the previous target and setup folder before proceeding.');
  } else {
    if (afterHandoff) throw new Error('No managed handoff found. Start normally for a new installation.');
    // An exclusive mkdir in prepareInstance prevents two concurrent first
    // starts from initializing the same data. Never adopt partial state.
    if (await exists(instance)) throw new Error('Found server data without current.json. Keep the server folder and database together. Restore the matching current.json or set MEDIAMANAGER_DATA_DIR to a separate empty directory for a new installation.');
  }
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)
    throw new Error('Invalid MEDIAMANAGER_HTTP_PORT. Choose a free port from 1 to 65535. The default is 8096.');
  await checkPort(Number(port));
  const schema = 'media_' + randomUUID().replaceAll('-', '');
  const result = await prepareInstance(['--new', instance, '--port', port,
    '--schema', schema, '--postgres-url-env', 'MEDIAMANAGER_POSTGRES'], env);
  if (!result.verified || result.schema !== schema || result.instancePath !== instance) throw new Error('First start failed verification.');
  if (previous && old) {
    if (old !== await readFile(target, 'utf8')) throw new Error('The active server changed during setup.');
    if (hint) await writeFile(path.join(instance, 'config', sourceHint), JSON.stringify(hint), { mode: 0o600, flag: 'wx', flush: true });
    await writeFile(previous, old, { mode: 0o600, flag: 'wx', flush: true });
  }
  await publishProductionTarget(target, { instancePath: instance, postgresSchema: schema,
    storageConfigurationPath: null, postgresUrlEnvironment: 'MEDIAMANAGER_POSTGRES' }, { environment: env });
  return setupSelection(env, base, target);
}
