import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { directory, exists } from '../../src/migration/emby/files.js';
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

// Only the command-line application owns first use. A caller selecting
// an instance or target always gets the normal strict production checks.
export async function serverSelection(input: ProductionEnvironment) {
  const env = await resolveProductionEnvironment(input);
  if (!env.MEDIAMANAGER_POSTGRES?.trim() || ['MEDIAMANAGER_INSTANCE', 'MEDIAMANAGER_POSTGRES_SCHEMA', 'MEDIAMANAGER_STORAGE']
    .some(name => env[name] !== undefined)) return env;
  const location = applicationData(env);
  if (!path.isAbsolute(location) || location.startsWith('\\\\') || path.resolve(location) === path.parse(location).root)
    throw new Error('Use an absolute local MediaManager data directory.');
  const port = env.MEDIAMANAGER_HTTP_PORT ?? '8096';
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error('Invalid MEDIAMANAGER_HTTP_PORT.');
  await mkdir(location, { recursive: true, mode: 0o700 });
  const base = await directory(location);
  const target = path.join(base, 'current.json');
  if (await exists(target)) {
    if (!(await lstat(target)).isFile() || await realpath(target) !== target) throw new Error('Invalid MediaManager target file.');
  } else {
    // An exclusive mkdir in prepareInstance prevents two concurrent first
    // starts from initializing the same data. Never adopt partial state.
    const instance = path.join(base, 'server');
    if (await exists(instance)) throw new Error('Found server data without current.json. Inspect the previous initialization before continuing.');
    const schema = 'media_' + randomUUID().replaceAll('-', '');
    const result = await prepareInstance(['--new', instance, '--port', port,
      '--schema', schema, '--postgres-url-env', 'MEDIAMANAGER_POSTGRES'], env);
    if (!result.verified || result.schema !== schema || result.instancePath !== instance) throw new Error('First start failed verification.');
    await publishProductionTarget(target, { instancePath: instance, postgresSchema: schema,
      storageConfigurationPath: null, postgresUrlEnvironment: 'MEDIAMANAGER_POSTGRES' }, { environment: env });
  }
  return resolveProductionEnvironment({ ...env, MEDIAMANAGER_TARGET: target });
}
