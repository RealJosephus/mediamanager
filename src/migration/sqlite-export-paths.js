import { NativeTextCell, nativeTextCell } from '../database/native-text.js';
import path from 'node:path';
import { tokenizeJson } from '../core/json-tokens.js';
import { nativeModel } from '../database/model.js';
import { createPortableJellyfinPathProjector } from '../storage/portable-mount-contract.js';
import { instancePathApi } from './instance-paths.js';

const directPathColumns = Object.freeze(new Map([
  ['BaseItemImageInfos', ['Path']],
  ['BaseItems', ['Path']],
  ['Chapters', ['ImagePath']],
  ['ImageInfos', ['Path']],
  ['MediaStreamInfos', ['Path']],
]));

// These rows identify Jellyfin-owned instance state, not media. Their paths
// may be absolute in older/native databases and must never force callers to
// advertise the local data directory as a portable media mount.
const instanceStatePathColumns = new Set([
  'Chapters.ImagePath',
  'ImageInfos.Path',
]);

const instanceStateBaseItemTypes = new Set([
  'AggregateFolder',
  'BasePluginFolder',
  'CollectionFolder',
  'ManualPlaylistsFolder',
  'PlaylistsFolder',
  'UserRootFolder',
  'UserView',
]);

const nativeHttpBaseItemTypes = new Set([
  'MediaBrowser.Controller.Entities.Audio.Audio',
  'MediaBrowser.Controller.Entities.Book',
  'MediaBrowser.Controller.Entities.Movies.Movie',
  'MediaBrowser.Controller.Entities.Photo',
  'MediaBrowser.Controller.LiveTv.LiveTvChannel',
]);

const dataPathArrays = new Set([
  'AdditionalParts',
  'AudioFiles',
  'LocalAlternateVersions',
  'LyricFiles',
  'PhysicalLocationsList',
  'SubtitleFiles',
]);
const dataPathProperties = new Set([...dataPathArrays, 'LinkedAlternateVersions', 'ShortcutPath']);
const baseItemPathFields = ['Path', 'Type', 'ChannelId', 'Data'];

const selfLocatedFolderTypes = new Set([
  'MediaBrowser.Controller.Entities.AggregateFolder',
  'MediaBrowser.Controller.Entities.CollectionFolder',
]);

const nonzeroGuidPattern = /^(?!00000000-0000-0000-0000-000000000000$)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function directPathOptions(tableName, column, row) {
  if (instanceStatePathColumns.has(`${tableName}.${column}`)) {
    return { allowInternalPath: true, instanceState: true };
  }
  if (column !== 'Path') return {};
  // Both repositories can contain Jellyfin-owned generated metadata as an
  // absolute legacy path. Rewrite values that do belong to a media mount, but
  // do not force unrelated instance-state paths into that contract.
  if (tableName === 'BaseItemImageInfos') return {
    allowInternalPath: true, allowInstanceState: true, protocolPolicy: 'http', requireMount: false,
  };
  if (tableName === 'MediaStreamInfos') return {
    allowInternalPath: true, allowInstanceState: true, requireMount: false,
  };
  if (tableName === 'BaseItems') return {
    allowInternalPath: true,
    instanceState: instanceStateBaseItemTypes.has(row.Type?.split('.').at(-1)),
    // These observed native media types persist HTTP(S) identities separately
    // from their typed CanDownload gate. Channel media URLs retain their
    // independent policy; other items require filesystem identities.
    protocolPolicy: nonzeroGuidPattern.test(row.ChannelId) ? 'media'
      : nativeHttpBaseItemTypes.has(row.Type) ? 'http' : 'none',
  };
  return {};
}

function canonicalInstanceStateRoots(value) {
  if (value == null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'metadata,programData') {
    throw new TypeError('instanceStatePaths must contain exactly programData and metadata');
  }
  const pathApi = instancePathApi(value.programData);
  const result = { pathApi };
  for (const key of ['programData', 'metadata']) {
    if (typeof value[key] !== 'string' || value[key].includes('\0') || !pathApi.isAbsolute(value[key])
      || instancePathApi(value[key]) !== pathApi) {
      throw new TypeError(`instanceStatePaths.${key} must be an absolute path`);
    }
    result[key] = pathApi.resolve(value[key]);
  }
  return result;
}

// Windows considers a single leading separator absolute, even though its drive
// is implicit. Preserve such identities without resolving the consumer drive.
const fullyQualifiedInstancePath = (value, api) => api.isAbsolute(value)
  && (api !== path.win32 || api.parse(value).root.length > 1);

function virtualInstanceStatePath(value, roots, targetRoots = null) {
  if (!roots || typeof value !== 'string') return value;
  const sourcePath = roots.pathApi, targetPath = targetRoots?.pathApi ?? sourcePath;
  const targetRelative = relative => {
    if (sourcePath === targetPath) return relative;
    const segments = relative === '' ? [] : relative.split(sourcePath === path.win32 ? /[\\/]/u : /\//u);
    if (segments.some(segment => !segment || segment === '.' || segment === '..'
      || targetPath === path.win32 && /[\\:]/u.test(segment))) {
      throw new Error('An instance state path cannot be represented beneath the target root');
    }
    return segments.join(targetPath.sep);
  };
  // Packaged paths already virtualized by the producer still carry that
  // producer's separators. Translate only these known instance-state roles.
  if (targetRoots && sourcePath !== targetPath) {
    const virtual = /^(%AppDataPath%|%MetadataPath%)(?:[\\/](.*))?$/iu.exec(value);
    if (virtual) return virtual[1] + (virtual[2] === undefined ? '' : targetPath.sep + targetRelative(virtual[2]));
  }
  if (!fullyQualifiedInstancePath(value, sourcePath)) return value;
  if (instancePathApi(value) !== sourcePath) return value;
  // Match Jellyfin's ReverseVirtualPath ordering: first DataPath
  // (ProgramDataPath/data), then internal metadata. In particular,
  // ProgramDataPath/root is an absolute native path, never %AppDataPath%/root.
  for (const [root, token] of [[sourcePath.join(roots.programData, 'data'), '%AppDataPath%'], [roots.metadata, '%MetadataPath%']]) {
    const relative = sourcePath.relative(root, sourcePath.resolve(value));
    if (relative === '' || !sourcePath.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${sourcePath.sep}`)) {
      return relative === '' ? token : `${token}${targetPath.sep}${targetRelative(relative)}`;
    }
  }
  if (targetRoots) {
    const relative = sourcePath.relative(roots.programData, sourcePath.resolve(value));
    if (relative === '' || !sourcePath.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${sourcePath.sep}`)) {
      return targetPath.join(targetRoots.programData, targetRelative(relative));
    }
  }
  return value;
}

function sameInstancePath(left, right, roots) {
  const a = virtualInstanceStatePath(left, roots);
  const b = virtualInstanceStatePath(right, roots);
  if (a === b) return true;
  if (!roots) return false;
  const api = roots.pathApi;
  if (fullyQualifiedInstancePath(a, api) && fullyQualifiedInstancePath(b, api) && instancePathApi(a) === api && instancePathApi(b) === api) {
    const ra = api.resolve(a), rb = api.resolve(b);
    return api === path.win32 ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  }
  return api === path.win32 && a.toLowerCase() === b.toLowerCase();
}

function propertyNodes(node, name) {
  return node?.properties?.filter(([key]) => key === name).map(([, value]) => value) ?? [];
}

function stringNode(node, label, project, replacements, { nullable = true, ...options } = {}) {
  if (node.value === null && nullable) return;
  if (typeof node.value !== 'string') throw new Error(`${label} is not a string path`);
  const replacement = project(node.value, label, options);
  if (replacement !== node.value) replacements.push({ start: node.start, end: node.end, value: JSON.stringify(replacement) });
}

function projectImagePath(value, label, project, options) {
  if (typeof value !== 'string' || !value.includes('|')) return project(value, label, options);
  return value.split('|').map((candidate, index) => project(candidate, `${label}[${index}]`, options)).join('|');
}

function projectBaseItemData(value, project, label, { physicalLocationOwnerPath, instanceRoots } = {}) {
  if (value == null) return value;
  if (typeof value !== 'string') throw new TypeError(`${label} must be JSON text`);
  let root;
  // Jellyfin deliberately tolerates opaque/legacy Data values when a row
  // cannot be deserialized. There is no sound way to interpret paths in such
  // a value, so retain its exact text instead of corrupting an R7 exchange.
  try {
    const data = JSON.parse(value);
    if (data === null || typeof data !== 'object' || !Object.keys(data).some(key => dataPathProperties.has(key))) return value;
    // Only the token view retains every occurrence and its original spelling.
    root = tokenizeJson(value);
  }
  catch { return value; }
  if (!root.properties) return value;
  const replacements = [];
  for (const property of dataPathArrays) for (const node of propertyNodes(root, property)) {
    if (node.value === null) continue;
    if (!node.items) throw new Error(`${label}.${property} is not a path array`);
    for (const [index, item] of node.items.entries()) {
      // Root folder resolution includes its own configuration directory alongside
      // the media targets read from its shortcuts. Only that exact owner path
      // belongs to instance state; every other location still needs a mount.
      const owner = property === 'PhysicalLocationsList' && typeof physicalLocationOwnerPath === 'string'
        && typeof item.value === 'string'
        && sameInstancePath(item.value, physicalLocationOwnerPath, instanceRoots);
      stringNode(item, `${label}.${property}[${index}]`, project, replacements,
        owner ? { instanceState: true, allowInternalPath: true } : {});
    }
  }
  for (const node of propertyNodes(root, 'LinkedAlternateVersions')) {
    if (node.value === null) continue;
    if (!node.items) throw new Error(`${label}.LinkedAlternateVersions is not an array`);
    for (const [index, item] of node.items.entries()) {
      if (!item.properties) throw new Error(`${label}.LinkedAlternateVersions[${index}] is not an object`);
      for (const pathNode of propertyNodes(item, 'Path')) {
        stringNode(pathNode, `${label}.LinkedAlternateVersions[${index}].Path`, project, replacements);
      }
    }
  }
  // Remote shortcut URLs are a native Jellyfin media contract (for example a
  // .strm item), not a VFS backend leak. Filesystem shortcut values are still
  // mapped and internal VFS access paths are still rejected.
  for (const node of propertyNodes(root, 'ShortcutPath')) {
    stringNode(node, `${label}.ShortcutPath`, project, replacements, { protocolPolicy: 'media' });
  }
  replacements.sort((left, right) => right.start - left.start);
  let output = value;
  for (const replacement of replacements) output = output.slice(0, replacement.start) + replacement.value + output.slice(replacement.end);
  return output;
}

export function createSqliteExportPathProjector({ sourceContract = null, targetContract = sourceContract,
  instanceStatePaths = null, targetInstanceStatePaths = null } = {}) {
  const instanceRoots = canonicalInstanceStateRoots(instanceStatePaths);
  const targetInstanceRoots = canonicalInstanceStateRoots(targetInstanceStatePaths);
  if (targetInstanceRoots && !instanceRoots) throw new TypeError('Target instance paths require their explicit source instance paths');
  const projectMediaPath = createPortableJellyfinPathProjector(sourceContract, targetContract);
  const auditInstancePath = sourceContract === targetContract
    ? projectMediaPath : createPortableJellyfinPathProjector(sourceContract);
  const statistics = { auditedPaths: 0, rewrittenPaths: 0 };
  const project = (value, label, options = {}) => {
    if (value == null || value === '') return value;
    statistics.auditedPaths += 1;
    const { instanceState = false, allowInstanceState = false, ...pathOptions } = options;
    const instanceProjected = instanceState || allowInstanceState
      ? virtualInstanceStatePath(value, instanceRoots, targetInstanceRoots) : value;
    const translatedToTargetInstance = (instanceState || allowInstanceState) && instanceProjected !== value;
    let projected;
    if (translatedToTargetInstance) {
      // Validate source value against source contract without re-projecting the
      // already-translated target instance-state path through source mounts.
      auditInstancePath(value, { label, requireMount: false, ...pathOptions, allowInternalPath: true });
      projected = instanceProjected;
    } else {
      const projectPath = instanceState ? auditInstancePath : projectMediaPath;
      projected = projectPath(instanceProjected, {
        label,
        requireMount: sourceContract !== null,
        ...pathOptions,
        ...(instanceState ? { requireMount: false } : {}),
      });
    }
    if (projected !== value) statistics.rewrittenPaths += 1;
    return projected;
  };
  const projectStringRow = (tableName, row) => {
    let result = row;
    const assign = (key, value) => {
      if (value === row[key]) return;
      if (result === row) result = { ...row };
      result[key] = value;
    };
    for (const column of directPathColumns.get(tableName) ?? []) {
      const label = `${tableName}.${column}`;
      const options = directPathOptions(tableName, column, row);
      assign(column, tableName === 'BaseItemImageInfos' && column === 'Path'
        ? projectImagePath(row[column], label, project, options)
        : project(row[column], label, options));
    }
    if (tableName === 'BaseItems') {
      assign('Data', projectBaseItemData(row.Data, project, 'BaseItems.Data', {
        physicalLocationOwnerPath: selfLocatedFolderTypes.has(row.Type) ? row.Path : undefined,
        instanceRoots,
      }));
    }
    return result;
  };
  const projectRow = (tableName, row) => {
    const fields = tableName === 'BaseItems' ? baseItemPathFields : directPathColumns.get(tableName);
    if (!fields) return row;
    const semantic = {};
    let opaqueData = false;
    for (const key of fields) {
      const value = row[key];
      if (value == null) { semantic[key] = value; continue; }
      if (!(value instanceof NativeTextCell)) throw new TypeError('Path projection requires raw native TEXT cells.');
      try { semantic[key] = value.string(); }
      catch (error) {
        if (key !== 'Data') throw error;
        opaqueData = true;
        semantic.Data = null;
      }
    }
    const projected = projectStringRow(tableName, semantic);
    let result = row;
    for (const key of fields) {
      if ((opaqueData && key === 'Data') || projected[key] === semantic[key]) continue;
      if (result === row) result = { ...row };
      result[key] = projected[key] == null ? projected[key] : nativeTextCell(projected[key]);
    }
    return result;
  };
  return {
    projectRow,
    statistics: () => Object.freeze({ ...statistics }),
  };
}

/** Audit and, when an explicit target contract differs, rewrite a newly-created
 * SQLite export in one transaction. No runtime PostgreSQL row is mutated. */
export async function rewriteSqliteExportPaths(database, options = {}) {
  if (database?.dialect !== 'sqlite') throw new TypeError('SQLite export path rewriting requires a SQLite target');
  const { batchSize: requestedBatchSize = 128, signal } = options;
  if (!Number.isSafeInteger(requestedBatchSize) || requestedBatchSize < 1) throw new TypeError('SQLite export path rewrite batchSize must be positive');
  const batchSize = Math.min(requestedBatchSize, 128);
  const projector = createSqliteExportPathProjector(options);
  database.database.exec('BEGIN IMMEDIATE');
  try {
    for (const [tableName, columns] of directPathColumns) {
      const table = nativeModel.tables.find(candidate => candidate.name === tableName);
      let after;
      for (;;) {
        signal?.throwIfAborted();
        const rows = await database.rows(tableName, { limit: batchSize, ...(after === undefined ? {} : { after }), consumer: 'exchange' });
        for (const row of rows) {
          const projected = projector.projectRow(tableName, row);
          if (projected !== row) {
            const changes = {};
            for (const column of [...columns, ...(tableName === 'BaseItems' ? ['Data'] : [])]) {
              if (projected[column] !== row[column]) changes[column] = projected[column];
            }
            if (Object.keys(changes).length) {
              await database.update(tableName, Object.fromEntries(table.primaryKey.map(key => [key, row[key]])), changes);
            }
          }
        }
        if (rows.length < batchSize) break;
        // Only path/Data cells change; the complete primary-key cursor remains
        // stable while every original row is audited in the same order.
        after = Object.fromEntries(table.primaryKey.map(key => [key, rows.at(-1)[key]]));
      }
    }
    database.database.exec('COMMIT');
  } catch (error) {
    try { database.database.exec('ROLLBACK'); } catch { /* Preserve primary failure. */ }
    throw error;
  }
  return projector.statistics();
}
