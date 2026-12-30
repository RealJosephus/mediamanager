import { lstat, opendir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { readConfigurationFile } from '../../src/core/configuration-file.js';
import { readServerIdentity } from '../../src/core/server-identity.js';
import { directory, exists, inside } from '../../src/migration/emby/files.js';
import { rebaseSystemConfiguration } from '../../src/migration/instance-system-configuration.js';
import { metadataVolumeMarker } from '../../src/migration/metadata-volume.js';

const db = path.join('data', 'jellyfin.db');
const physical = (value: string) => {
  if (!path.isAbsolute(value) || path.resolve(value) === path.parse(value).root ||
    process.platform === 'win32' && /^(?:\\\\|\/\/)/u.test(value))
    throw new Error('Choose a local absolute directory below a filesystem root.');
  return path.resolve(value);
};
async function matchingDirectories(candidates: string[], member: string) {
  const found: string[] = [];
  for (const candidate of candidates) {
    if (!await exists(path.join(candidate, member))) continue;
    const value = await directory(candidate);
    if (!found.some(other => !path.relative(other, value))) found.push(value);
  }
  return found;
}
async function unique(candidates: string[], member: string, label: string) {
  const found = await matchingDirectories(candidates, member);
  if (found.length !== 1) throw new Error('Choose one ' + label + ' directory explicitly. Found ' + found.length + ' matching locations.');
  return found[0];
}

function userDirectories(env: NodeJS.ProcessEnv) {
  const folder = (value: string | undefined, fallback: string) =>
    path.join(value && path.isAbsolute(value) ? value : path.join(homedir(), fallback), 'jellyfin');
  return { data: folder(env.XDG_DATA_HOME, '.local/share'), config: folder(env.XDG_CONFIG_HOME, '.config'),
    cache: folder(env.XDG_CACHE_HOME, '.cache') };
}

export async function installationPaths(environment: NodeJS.ProcessEnv) {
  const base = environment.JELLYFIN_DATA_DIR;
  const options = base ? [base] : process.platform === 'win32'
    ? [environment.ProgramData && path.join(environment.ProgramData, 'Jellyfin', 'Server'),
      environment.LOCALAPPDATA && path.join(environment.LOCALAPPDATA, 'Jellyfin')]
    : ['/var/lib/jellyfin', '/config', userDirectories(environment).data,
      ...(process.platform === 'darwin' ? [path.join(homedir(), 'Library/Application Support/jellyfin')] : [])];
  return options.filter((option): option is string => !!option).map(physical);
}

export async function jellyfinInstallations(env: NodeJS.ProcessEnv) {
  const roots = await installationPaths(env);
  return matchingDirectories(roots.flatMap(root => [root, path.join(root, 'data')]), db);
}

export class MetadataConflict extends Error {}

// Changing Jellyfin's artwork path often leaves the previous directory
// empty. Never merge its contents with the active tree or follow links.
export async function checkUnusedMetadata(root: string) {
  const entries = await opendir(await directory(root));
  try {
    if (await entries.read())
      throw new MetadataConflict('Both active and inactive metadata directories exist. Preserve both in a state package before converting.');
  } finally { await entries.close(); }
}

export async function jellyfinLayout(source: string, returning: boolean, args: Record<string, string | undefined>,
  environment: NodeJS.ProcessEnv) {
  const auto = source === 'auto' && !returning;
  const candidates = auto ? await installationPaths(environment) : [physical(source)];
  const data = returning ? await directory(path.join(await directory(candidates[0]), 'data'))
    : await unique(candidates.flatMap(candidate => [candidate, path.join(candidate, 'data')]), db, 'Jellyfin program data');
  const canonical = path.basename(data).toLowerCase() === 'data' && await exists(path.join(path.dirname(data), 'config/system.xml'));
  const parent = returning || canonical ? path.dirname(data) : data;
  const system = data === '/var/lib/jellyfin';
  const user = userDirectories(environment);
  const personal = !returning && !system && !['win32', 'darwin'].includes(process.platform) &&
    (!path.relative(user.data, data) || !!environment.JELLYFIN_DATA_DIR && !path.relative(environment.JELLYFIN_DATA_DIR, data));
  const fromEnvironment = auto || !returning && !!environment.JELLYFIN_DATA_DIR &&
    [data, parent].some(root => !path.relative(environment.JELLYFIN_DATA_DIR!, root));
  const explicitConfig = args['--config'] || (fromEnvironment && environment.JELLYFIN_CONFIG_DIR);
  const fallbackConfig = personal && !(await exists(path.join(data, 'config'))) &&
    !(await exists(path.join(parent, 'config/system.xml'))) ? [user.config] : [];
  const config = await unique(explicitConfig ? [physical(explicitConfig)] : returning ? [path.join(parent, 'config')]
    : [path.join(parent, 'config'), path.join(data, 'config'), ...(system ? ['/etc/jellyfin'] : []),
      ...(path.basename(data) === 'data' ? [path.dirname(data)] : []), ...fallbackConfig], 'system.xml', 'configuration');
  const sqlite = path.join(data, db);
  await directory(path.dirname(sqlite));
  for (const file of [path.join(config, 'system.xml'), path.join(config, 'network.xml'), path.join(data, 'data/device.txt'),
    ...returning ? [] : [sqlite]]) {
    if (!(await lstat(file)).isFile() || path.relative(await realpath(file), file)) throw new Error('An ordinary server file is required: ' + file);
  }
  const serverId = await readServerIdentity(path.join(data, 'data'));
  const settings = await readConfigurationFile(path.join(config, 'system.xml'), 'server');
  const network = await readConfigurationFile(path.join(config, 'network.xml'), 'network');
  if (!settings || !network) throw new Error('Both Jellyfin server and network settings are required for migration.');
  const configured = (name: string) => {
    const value = settings[name];
    if (value == null || value === '') return undefined;
    if (typeof value !== 'string') throw new Error('Invalid configured ' + name);
    return physical(value);
  };
  const existing = async (explicit: string | undefined, fallback: string) =>
    explicit ? directory(physical(explicit)) : await exists(fallback) ? directory(fallback) : undefined;
  const initialMetadata = configured('MetadataPath'), initialCache = configured('CachePath');
  const metadata = await existing(args['--metadata-root'] ?? initialMetadata, path.join(data, 'metadata'));
  const cache = await existing(args['--cache'] || initialCache || (fromEnvironment ? environment.JELLYFIN_CACHE_DIR : undefined),
    system ? '/var/cache/jellyfin' : personal && !canonical ? user.cache : path.join(parent, 'cache'));
  const log = await existing(args['--log'] || (fromEnvironment ? environment.JELLYFIN_LOG_DIR : undefined),
    system ? '/var/log/jellyfin' : path.join(parent, 'log'));
  const paths = { data, config, cache, log, metadata };
  const roots = Object.values(paths).filter((value): value is string => !!value);
  for (const [index, root] of roots.entries()) {
    physical(root);
    for (const other of roots.slice(index + 1)) {
      const container = root === data && other === config && path.dirname(data) === config
        && path.basename(data) === 'data' && path.basename(config) === 'config';
      if (!path.relative(root, other) || inside(other, root) && !container || inside(root, other) && root !== data && root !== config)
        throw new Error('Overlapping state directories require explicit separate paths.');
    }
    if (root !== data && inside(path.dirname(sqlite), root)) throw new Error('A state directory overlaps the database.');
  }
  const fallback = path.join(data, 'metadata');
  const unusedMetadata = metadata && path.relative(metadata, fallback) && await exists(fallback) ? fallback : undefined;
  if (unusedMetadata) await checkUnusedMetadata(unusedMetadata);
  const metadataMode = args['--metadata'] ?? 'copy';
  if (!['copy', 'reuse'].includes(metadataMode)) throw new Error('Choose --metadata copy or --metadata reuse.');
  if (metadataMode === 'reuse' && !metadata) throw new Error('No existing metadata directory to reuse.');
  const changes = {
    ...initialCache && { CachePath: '' },
    ...metadataMode === 'reuse' ? { MetadataPath: metadata! } : initialMetadata ? { MetadataPath: '' } : {},
  };
  const systemFile = path.join(config, 'system.xml');
  const xml = Object.keys(changes).length
    ? rebaseSystemConfiguration(await readFile(systemFile), changes, { allowNewMetadataPath: true }) : undefined;
  // An operator may mount a stopped container's artwork elsewhere. Absolute
  // database references still use the name in the original configuration.
  const metadataIdentity = initialMetadata ?? metadata ?? fallback;
  return { paths, sqlite, serverId, roots, metadataMode, metadataIdentity, xml, parent, unusedMetadata };
}

// Local and remote installations use the same physical roots and exclude
// the same transient SQLite files. Never transfer an old volume binding.
export function jellyfinSections(layout: Awaited<ReturnType<typeof jellyfinLayout>>) {
  return Object.entries(layout.paths).map(([name, root]) => {
    const relative = name === 'metadata' ? 'data/metadata' : name;
    const exclude = new Set(layout.roots.filter(other => root && other !== root && inside(root, other))
      .map(other => path.relative(root!, other).split(path.sep).join('/')));
    if (name === 'config' || name === 'data' && layout.parent === root) exclude.add(metadataVolumeMarker);
    if (name === 'data') {
      if (layout.unusedMetadata) exclude.add('metadata');
      for (const suffix of ['', '-wal', '-journal', '-shm']) exclude.add('data/jellyfin.db' + suffix);
    }
    return { name, root, relative, exclude };
  });
}
