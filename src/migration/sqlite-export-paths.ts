import { NativeTextCell, nativeTextCell } from '../database/native-text.js';
import path from 'node:path';
import { tokenizeJson } from '../core/json-tokens.js';
import type { JsonSpan, JsonToken } from '../core/json-tokens.js';
import { tableDefinition } from '../database/model.js';
import type { SqliteDatabase } from '../database/sqlite.js';
import { canonicalPortableMountContract, createPortableJellyfinPathProjector } from '../storage/portable-mount-contract.js';
import { instancePathApi } from './instance-paths.js';
import type { InstancePathApi } from './instance-paths.js';

type PathValue = string | null | undefined;
type PathRow = Record<string, PathValue>;
export type ExchangeRow = Record<string, unknown>;
export interface InstanceStatePaths { programData: string; metadata: string }
type InstanceStateRoots = InstanceStatePaths & { pathApi: InstancePathApi };
type PathOptions = NonNullable<Parameters<ReturnType<typeof createPortableJellyfinPathProjector>>[1]> &
  { instanceState?: boolean; allowInstanceState?: boolean };
type PathProjection = (value: PathValue, label: string, options?: PathOptions) => PathValue;
type JsonReplacement = JsonSpan & { value: string };
export interface SqliteExportPathOptions {
  sourceContract?: unknown;
  targetContract?: unknown;
  instanceStatePaths?: InstanceStatePaths | null;
  targetInstanceStatePaths?: InstanceStatePaths | null;
}
export interface PathProjectionStatistics { readonly auditedPaths: number; readonly rewrittenPaths: number }

const directPathColumns = Object.freeze(new Map([
  ['BaseItemImageInfos', ['Path']],
  ['BaseItems', ['Path']],
  ['Chapters', ['ImagePath']],
  ['ImageInfos', ['Path']],
  ['MediaStreamInfos', ['Path']],
]));

// Older databases can store absolute paths to instance data. Keep those
// paths local when exporting portable media mounts.
const instanceStatePathColumns = new Set([
  'Chapters.ImagePath',
  'ImageInfos.Path',
]);

const instanceStateBaseItemTypes = new Set<string | undefined>([
  'AggregateFolder',
  'BasePluginFolder',
  'CollectionFolder',
  'ManualPlaylistsFolder',
  'PlaylistsFolder',
  'UserRootFolder',
  'UserView',
]);

const nativeHttpBaseItemTypes = new Set<PathValue>([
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

const selfLocatedFolderTypes = new Set<PathValue>([
  'MediaBrowser.Controller.Entities.AggregateFolder',
  'MediaBrowser.Controller.Entities.CollectionFolder',
]);

const nonzeroGuidPattern = /^(?!00000000-0000-0000-0000-000000000000$)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function directPathOptions(tableName: string, column: string, row: PathRow): PathOptions {
  if (instanceStatePathColumns.has(`${tableName}.${column}`)) {
    return { allowInternalPath: true, instanceState: true };
  }
  if (column !== 'Path') return {};
  // Generated metadata can have an absolute legacy path. Rewrite only paths
  // that belong to a media mount.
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
    protocolPolicy: nonzeroGuidPattern.test(String(row.ChannelId)) ? 'media'
      : nativeHttpBaseItemTypes.has(row.Type) ? 'http' : 'none',
  };
  return {};
}

function canonicalInstanceStateRoots(value: InstanceStatePaths | null): InstanceStateRoots | null {
  if (value == null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'metadata,programData') {
    throw new TypeError('instanceStatePaths must contain exactly programData and metadata');
  }
  const pathApi = instancePathApi(value.programData);
  const result = { pathApi, programData: '', metadata: '' };
  for (const key of ['programData', 'metadata'] as const) {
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
const fullyQualifiedInstancePath = (value: string, api: InstancePathApi) => api.isAbsolute(value)
  && (api !== path.win32 || api.parse(value).root.length > 1);

function virtualInstanceStatePath(value: string, roots: InstanceStateRoots | null, targetRoots: InstanceStateRoots | null = null): string {
  if (!roots || typeof value !== 'string') return value;
  const sourcePath = roots.pathApi, targetPath = targetRoots?.pathApi ?? sourcePath;
  const targetRelative = (relative: string) => {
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
  // Substitute DataPath before internal metadata. ProgramDataPath/root stays absolute.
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

function sameInstancePath(left: string, right: string, roots: InstanceStateRoots | null): boolean {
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

function propertyNodes(node: JsonToken, name: string): JsonToken[] {
  return node?.properties?.filter(([key]) => key === name).map(([, value]) => value) ?? [];
}

function stringNode(node: JsonToken, label: string, project: PathProjection, replacements: JsonReplacement[],
  { nullable = true, ...options }: PathOptions & { nullable?: boolean } = {}): void {
  if (node.value === null && nullable) return;
  if (typeof node.value !== 'string') throw new Error(`${label} is not a string path`);
  const replacement = project(node.value, label, options);
  if (replacement !== node.value) replacements.push({ start: node.start, end: node.end, value: JSON.stringify(replacement) });
}

function projectImagePath(value: PathValue, label: string, project: PathProjection, options: PathOptions): PathValue {
  if (typeof value !== 'string' || !value.includes('|')) return project(value, label, options);
  return value.split('|').map((candidate, index) => project(candidate, `${label}[${index}]`, options)).join('|');
}

function projectBaseItemData(value: PathValue, project: PathProjection, label: string, {
  physicalLocationOwnerPath, instanceRoots
}: { physicalLocationOwnerPath?: PathValue; instanceRoots: InstanceStateRoots | null }): PathValue {
  if (value == null) return value;
  if (typeof value !== 'string') throw new TypeError(`${label} must be JSON text`);
  let root: JsonToken;
  // Preserve the exact text of opaque legacy Data values during exchange.
  try {
    const data: unknown = JSON.parse(value);
    if (data === null || typeof data !== 'object' || !Object.keys(data).some(key => dataPathProperties.has(key))) return value;
    // Only the token view retains every occurrence and its original spelling.
    root = tokenizeJson(value);
  }
  catch { return value; }
  if (!root.properties) return value;
  const replacements: JsonReplacement[] = [];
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
  // Preserve remote .strm targets, map file paths and reject internal VFS paths.
  for (const node of propertyNodes(root, 'ShortcutPath')) {
    stringNode(node, `${label}.ShortcutPath`, project, replacements, { protocolPolicy: 'media' });
  }
  replacements.sort((left, right) => right.start - left.start);
  let output = value;
  for (const replacement of replacements) output = output.slice(0, replacement.start) + replacement.value + output.slice(replacement.end);
  return output;
}

export function createSqliteExportPathProjector({ sourceContract = null, targetContract = sourceContract,
  instanceStatePaths = null, targetInstanceStatePaths = null }: SqliteExportPathOptions = {}) {
  const instanceRoots = canonicalInstanceStateRoots(instanceStatePaths);
  const targetInstanceRoots = canonicalInstanceStateRoots(targetInstanceStatePaths);
  if (targetInstanceRoots && !instanceRoots) throw new TypeError('Target instance paths require their explicit source instance paths');
  const projectMediaPath = createPortableJellyfinPathProjector(sourceContract, targetContract);
  // An explicitly empty contract records the unchanged-path mode. It is
  // also the initial contract before a new server creates its first library.
  const pinned = sourceContract != null && canonicalPortableMountContract(sourceContract).mounts.length > 0;
  const auditInstancePath = sourceContract === targetContract
    ? projectMediaPath : createPortableJellyfinPathProjector(sourceContract);
  const statistics = { auditedPaths: 0, rewrittenPaths: 0 };
  const project: PathProjection = (value, label, options = {}) => {
    if (value == null || value === '') return value;
    statistics.auditedPaths += 1;
    const { instanceState = false, allowInstanceState = false, ...pathOptions } = options;
    const instanceProjected = instanceState || allowInstanceState
      ? virtualInstanceStatePath(value, instanceRoots, targetInstanceRoots) : value;
    const translatedToTargetInstance = (instanceState || allowInstanceState) && instanceProjected !== value;
    let projected: PathValue;
    if (translatedToTargetInstance) {
      // Validate source value against source contract without re-projecting the
      // already-translated target instance-state path through source mounts.
      auditInstancePath(value, { label, requireMount: false, ...pathOptions, allowInternalPath: true });
      projected = instanceProjected;
    } else {
      const projectPath = instanceState ? auditInstancePath : projectMediaPath;
      projected = projectPath(instanceProjected, {
        label,
        requireMount: pinned,
        ...pathOptions,
        ...(instanceState ? { requireMount: false } : {}),
      });
    }
    if (projected !== value) statistics.rewrittenPaths += 1;
    return projected;
  };
  const projectStringRow = (tableName: string, row: PathRow): PathRow => {
    let result = row;
    const assign = (key: string, value: PathValue) => {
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
  const projectRow = (tableName: string, row: ExchangeRow): ExchangeRow => {
    const fields = tableName === 'BaseItems' ? baseItemPathFields : directPathColumns.get(tableName);
    if (!fields) return row;
    const semantic: PathRow = {};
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
    statistics: (): PathProjectionStatistics => Object.freeze({ ...statistics }),
  };
}

/** Audit and, when an explicit target contract differs, rewrite a newly-created
 * SQLite export in one transaction. No runtime PostgreSQL row is mutated. */
export async function rewriteSqliteExportPaths(database: Pick<SqliteDatabase, 'dialect' | 'database' | 'rows' | 'update'>,
  options: SqliteExportPathOptions & { batchSize?: number; signal?: AbortSignal } = {}): Promise<PathProjectionStatistics> {
  if (database?.dialect !== 'sqlite') throw new TypeError('SQLite export path rewriting requires a SQLite target');
  const { batchSize: requestedBatchSize = 128, signal } = options;
  if (!Number.isSafeInteger(requestedBatchSize) || requestedBatchSize < 1) throw new TypeError('SQLite export path rewrite batchSize must be positive');
  const batchSize = Math.min(requestedBatchSize, 128);
  const projector = createSqliteExportPathProjector(options);
  database.database.exec('BEGIN IMMEDIATE');
  try {
    await rewritePathCells(database, projector, batchSize, signal);
    database.database.exec('COMMIT');
  } catch (error) {
    try { database.database.exec('ROLLBACK'); } catch { /* Preserve primary failure. */ }
    throw error;
  }
  return projector.statistics();
}

/** The caller owns a private transaction and has verified the target
 * namespace. Use the same native cells and key cursor as SQLite transfers. */
export async function rewritePathCells(
  database: Pick<import('./database-transfer.js').ExchangeReader, 'rows'> & {
    update(name: string, keys: ExchangeRow, values: ExchangeRow): unknown;
  },
  projector: ReturnType<typeof createSqliteExportPathProjector>, batchSize: number, signal?: AbortSignal,
) {
  for (const [tableName, columns] of directPathColumns) {
    const table = tableDefinition(tableName);
    let after: ExchangeRow | undefined;
    for (;;) {
      signal?.throwIfAborted();
      const rows = await database.rows(tableName, { limit: batchSize, ...(after === undefined ? {} : { after }), consumer: 'exchange' });
      for (const row of rows) {
        const projected = projector.projectRow(tableName, row);
        if (projected !== row) {
          const changes: ExchangeRow = {};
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
      const last = rows[rows.length - 1];
      after = Object.fromEntries(table.primaryKey.map(key => [key, last[key]]));
    }
  }
}
