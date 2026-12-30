import { CatalogOverlay, catalogList, type CatalogStore } from './catalog-store.js';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { readXml, textOf } from '../../core/xml.js';
import { decodeConfigurationXml } from '../../core/configuration-xml.js';
import { ordinalIgnoreCaseKey } from '../../storage/ordinal-comparer.js';
import { identityPathStyle } from '../../storage/uri.js';
import { rebaseSystemConfiguration } from '../instance-system-configuration.js';
import { cloneDirectory, directory, exists, fileHash, inside, makeWritableTree } from './files.js';
import { failureProperty } from '../../core/operation-failure.js';
import { matchesVobSubCompanion } from '../../playback/subtitle-source.js';
import type { ExchangeChange, ExchangeEndpoint, ExchangeEntry, ExchangeReport, ExchangeRow, ExchangeRows } from './exchange-contracts.js';

export interface AssetRoot { id: string; identityRoot: string; directory: string }
export interface ReviewedLibrary { identityRoot: string; root: string }
type MetadataSetting = { setting?: undefined; identity?: undefined } |
  { bytes: Buffer; file: string; setting: string; identity: string };
type CapturedAssets = Map<string, ReadonlyMap<string, string>>;
export type CollectedAssets = {
  directory: string; extra: boolean; identities: string[]; roots: readonly AssetRoot[]; captured: CapturedAssets;
};
type AssetProjection = Pick<CollectedAssets, 'directory' | 'identities' | 'roots' | 'captured'>
  & { targetLibrary?: string; libraryRoots?: readonly string[]; reviewedLibraries?: readonly ReviewedLibrary[] };
type AssetCollection = { instance: string; original: string; type: ExchangeEndpoint; stage: string; override?: string; shared?: string;
  roots: readonly AssetRoot[]; rows?: Iterable<ExchangeEntry>; report: ExchangeReport };
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: string | undefined): value is string => value !== undefined;
const pathApi = (value: string) => identityPathStyle(value) === 'windows' ? path.win32 : path.posix;
export const metadataDirectory = (root: string, type: ExchangeEndpoint) => path.join(root, type === 'emby' ? '' : 'data', 'metadata');
export const libraryRoot = (root: string, type: ExchangeEndpoint) => path.join(root, type === 'emby' ? '' : 'data', 'root');
const sidecar =
  /\.(?:nfo|xml|jpe?g|png|webp|avif|gif|bmp|tiff?|srt|vtt|ass|ssa|sub|idx|sup|lrc|bif|trickplay)$/iu;
function relativeTo(root: string, value: unknown) {
  const api = pathApi(root);
  if (typeof value !== 'string' || pathApi(value) !== api || !api.isAbsolute(value)) return null;
  const rel = api.relative(root, value);
  if (api.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + api.sep)) return null;
  return rel.split(api.sep).join('/');
}
const assetKey = (root: Pick<AssetRoot, 'identityRoot'>, name: string) => pathApi(root.identityRoot) === path.win32 ? ordinalIgnoreCaseKey(name) : name;
export function assetIdentity(media: unknown, value: string) {
  if (typeof media !== 'string' || !pathApi(media).isAbsolute(media) || pathApi(value).isAbsolute(value) ||
      /^[%\\/]|[:\u0000]/u.test(value)) return value;
  const api = pathApi(media);
  const segments = value.split(api === path.win32 ? /[\\/]/u : '/');
  return segments.some(part => !part || part === '..' || part === '.') ? value
    : api.join(api.dirname(media), ...segments);
}
function declaredLocation(roots: readonly AssetRoot[], identity: string) {
  for (const root of roots) {
    const name = relativeTo(root.identityRoot, identity);
    if (name) return { root, name };
  }
  return null;
}
function companionSubtitle(name: string, stream: Record<string, unknown>) {
  if (/\.idx$/iu.test(name)) return name.slice(0, -4) + '.sub';
  if (/\.sub$/iu.test(name) && /^(?:dvd_?sub(?:title)?|vobsub)$/iu.test(String(stream.Codec ?? ''))) return name.slice(0, -4) + '.idx';
  return null;
}
async function hasSubtitleCompanion(filename: string): Promise<boolean> {
  const missing = (error: unknown) => failureProperty(error, 'code') === 'ENOENT';
  try { return (await lstat(filename)).isFile(); }
  catch (error) { if (!missing(error)) throw error; }
  const requested = path.basename(filename);
  try {
    const siblings = await readdir(path.dirname(filename), { withFileTypes: true });
    return siblings.filter(entry => entry.isFile() && matchesVobSubCompanion(entry.name, requested)).length === 1;
  } catch (error) { if (missing(error)) return false; throw error; }
}
// A file beside a movie can stay on its existing read-only media mount.
// Only use a physical path selected by the operator, never a path from SQLite
// directly. Walk the components so a link cannot redirect the check.
async function mountedAsset(libraries: readonly ReviewedLibrary[], identity: string, stream?: Record<string, unknown>) {
  for (const { identityRoot, root } of libraries) {
    const name = relativeTo(identityRoot, identity);
    if (!name) continue;
    const parts = name.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || /[:\\\0]/u.test(part))) return 'missing';
    try {
      let folder = await directory(root);
      for (const part of parts.slice(0, -1)) {
        folder = path.join(folder, part);
        if (!(await lstat(folder)).isDirectory()) return 'missing';
      }
      const file = path.join(folder, parts[parts.length - 1]);
      if (!(await lstat(file)).isFile()) return 'missing';
      const handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      try { if (!(await handle.stat()).isFile()) return 'missing'; }
      finally { await handle.close(); }
      const pair = stream && companionSubtitle(file, stream);
      if (pair && !await hasSubtitleCompanion(pair)) return 'unpaired';
      return 'mounted';
    } catch { return 'missing'; }
  }
  return undefined;
}
function referencedFiles(rows: Iterable<ExchangeEntry>, roots: readonly AssetRoot[]) {
  const selected = new Map(roots.map(root => [root.id, new Set<string>()]));
  for (const [key, item] of rows) {
    if (!key.startsWith('item/')) continue;
    if (!item.Streams) throw new TypeError('Expected native media streams');
    for (const stream of item.Streams) {
      if (!stream.IsExternal || typeof stream.Path !== 'string' || !stream.Path) continue;
      const location = declaredLocation(roots, assetIdentity(item.Path, stream.Path));
      if (!location) continue;
      const { root, name } = location;
      const names = selected.get(root.id);
      if (!names) throw new Error('Referenced asset has no declared root: ' + root.id);
      names.add(assetKey(root, name));
      const pair = companionSubtitle(name, stream);
      if (pair) names.add(assetKey(root, pair));
    }
  }
  return selected;
}
export function assetRoots(value: unknown): AssetRoot[] {
  if (!Array.isArray(value))
    throw new Error('Asset roots must be an array of {id, identityRoot, directory} entries');
  const ids = new Set<string>(), identities = new Set<string>();
  const entries: readonly unknown[] = value;
  return entries
    .map((entry): AssetRoot => {
      if (
        !record(entry) ||
        typeof entry.id !== 'string' ||
        !/^[a-z0-9][a-z0-9_-]{0,62}$/u.test(entry.id) ||
        ids.has(entry.id)
      )
        throw new Error('Asset root IDs must be unique portable names');
      if (
        typeof entry.directory !== 'string' ||
        !path.isAbsolute(entry.directory) ||
        typeof entry.identityRoot !== 'string' ||
        !pathApi(entry.identityRoot).isAbsolute(entry.identityRoot)
      )
        throw new Error('Absolute physical directory and media identityRoot required for ' + entry.id);
      const identity = pathApi(entry.identityRoot).resolve(entry.identityRoot);
      const key = assetKey({ identityRoot: entry.identityRoot }, identity.replace(/[\\/]+$/u, ''));
      if (identities.has(key)) throw new Error('Asset root identity paths must be unique');
      identities.add(key);
      ids.add(entry.id);
      return { id: entry.id, identityRoot: entry.identityRoot, directory: path.resolve(entry.directory) };
    })
    .sort((a, b) => b.identityRoot.length - a.identityRoot.length);
}
async function readSetting(instance: string, type: ExchangeEndpoint): Promise<MetadataSetting> {
  const file = path.join(instance, 'config', 'system.xml');
  if (!(await exists(file))) return {};
  const bytes = await readFile(file);
  const setting = textOf(readXml(decodeConfigurationXml(bytes)), 'MetadataPath')?.trim();
  if (!setting) return {};
  const api = pathApi(setting);
  if (!api.isAbsolute(setting)) throw new Error('Configured MetadataPath must be absolute');
  return { bytes, file, setting, identity: type === 'emby' ? api.join(setting, 'metadata') : setting };
}
async function snapshotSidecars(entry: AssetRoot, destination: string, selection: ReadonlySet<string> | undefined, report: ExchangeReport) {
  if (!selection) throw new Error('Asset root has no inventory selection: ' + entry.id);
  const selected = selection;
  const root = await directory(entry.directory);
  if (path.parse(root).root === root || inside(root, destination) || inside(destination, root))
    throw new Error('Asset root must be a separate dedicated directory');
  async function walk(rel: string, collect: boolean): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    for (const member of (await readdir(path.join(root, rel), { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      if (member.name.includes(':') || member.name.includes('\\'))
        throw new Error('Non-portable asset member ' + member.name);
      const name = rel ? rel + '/' + member.name : member.name;
      const from = path.join(root, name);
      const entryStat = await lstat(from, { bigint: true });
      if (entryStat.isSymbolicLink()) {
        if (collect)
          report(
            'external',
            'asset',
            entry.id + '/' + name,
            'link',
            'provide a physical asset root for this link',
          );
        continue;
      }
      if (entryStat.isDirectory()) {
        for (const [k, v] of await walk(name, collect)) result.set(k, v);
        continue;
      }
      if (!entryStat.isFile() || (!sidecar.test(member.name) && !selected.has(assetKey(entry, name)))) continue;
      const to = path.join(destination, name);
      let handle: FileHandle;
      try {
        handle = await open(from, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      } catch (error) {
        if (failureProperty(error, 'code') === 'ELOOP') throw new Error('Source sidecar changed to a symbolic link: ' + name, { cause: error });
        throw error;
      }
      let sha: string, openedStat: BigIntStats;
      try {
        openedStat = await handle.stat({ bigint: true });
        if (!openedStat.isFile() || (entryStat.dev != null && entryStat.ino != null && (openedStat.dev !== entryStat.dev || openedStat.ino !== entryStat.ino))) {
          throw new Error('Source sidecar changed before reading: ' + name);
        }
        const h = createHash('sha256');
        const buffer = Buffer.allocUnsafe(64 * 1024);
        let position = 0;
        if (collect) {
          await mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
          const targetExists = await exists(to);
          if (targetExists) {
            for (;;) {
              const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
              if (!bytesRead) break;
              position += bytesRead;
              h.update(buffer.subarray(0, bytesRead));
            }
            sha = h.digest('hex');
            if ((await fileHash(to)) !== sha) throw new Error('Sidecar collides with existing metadata: ' + name);
          } else {
            const out = await open(to, 'wx', 0o600);
            try {
              for (;;) {
                const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
                if (!bytesRead) break;
                position += bytesRead;
                const chunk = buffer.subarray(0, bytesRead);
                h.update(chunk);
                let written = 0;
                while (written < chunk.length) {
                  written += (await out.write(chunk, written, chunk.length - written)).bytesWritten;
                }
              }
            } finally {
              await out.close();
            }
            sha = h.digest('hex');
            await utimes(to, Number(openedStat.atimeNs) / 1e9, Number(openedStat.mtimeNs) / 1e9);
            if ((await fileHash(to)) !== sha) throw new Error('Sidecar changed while copying: ' + name);
          }
        } else {
          for (;;) {
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
            if (!bytesRead) break;
            position += bytesRead;
            h.update(buffer.subarray(0, bytesRead));
          }
          sha = h.digest('hex');
        }
        const afterStat = await handle.stat({ bigint: true });
        if (afterStat.size !== openedStat.size || afterStat.mtimeNs !== openedStat.mtimeNs || afterStat.ctimeNs !== openedStat.ctimeNs) {
          throw new Error('Sidecar changed while reading: ' + name);
        }
      } finally {
        await handle.close();
      }
      result.set(name, sha);
    }
    return result;
  }
  const first = await walk('', true);
  if (JSON.stringify([...first]) !== JSON.stringify([...(await walk('', false))]))
    throw new Error('Source sidecars changed during capture');
  const captured = new Map<string, string>();
  for (const name of first.keys()) {
    const key = assetKey(entry, name);
    if (captured.has(key) && selected.has(key)) throw new Error('Ambiguous referenced file in asset root ' + entry.id + ': ' + name);
    captured.set(key, name);
  }
  return captured;
}
function activeMetadata(instance: string, original: string, type: ExchangeEndpoint, settings: MetadataSetting, override?: string) {
  if (override) return override;
  if (!settings.identity) return metadataDirectory(instance, type);
  if (type === 'emby' && relativeTo(original, settings.setting) === '') return metadataDirectory(instance, type);
  const local = relativeTo(original, settings.identity);
  return local === null ? settings.identity : path.join(instance, local);
}

export async function exchangeMetadataRoot(source: string, type: ExchangeEndpoint, override?: string) {
  return activeMetadata(source, source, type, await readSetting(source, type), override);
}
export async function cloneInstance(source: string, target: string, type: ExchangeEndpoint, override?: string,
  exclude?: ReadonlySet<string>) {
  const metadataRoot = await exchangeMetadataRoot(source, type, override);
  return cloneDirectory(source, target, { skipState: true, metadataRoot, exclude });
}

export async function collectAssets({ instance, original, type, stage, override, roots, rows = [], report, shared }: AssetCollection): Promise<CollectedAssets> {
  const standard = metadataDirectory(instance, type), settings = await readSetting(instance, type);
  if (shared) {
    if (roots.length) throw new Error('Use reviewed media mounts for an in-place handoff.');
    return { directory: shared, extra: false, roots, captured: new Map(),
      identities: [...new Set([settings.identity, metadataDirectory(original, type), override, shared].filter(text))] };
  }
  const active = activeMetadata(instance, original, type, settings, override);
  if (active !== standard && (!(await exists(active)) || !path.isAbsolute(active)))
    throw new Error(
      'Configured metadata is unavailable. Supply --metadata-root with the stopped physical metadata directory.',
    );
  const extra = active !== standard || roots.length > 0;
  const captured: CapturedAssets = new Map();
  if (extra) {
    if (await exists(active)) {
      if (path.parse(active).root === active)
        throw new Error('A filesystem root cannot be captured as metadata');
      await cloneDirectory(active, stage, { metadataRoot: active });
    } else await mkdir(stage, { mode: 0o700 });
    const referenced = referencedFiles(rows, roots);
    if (roots.length) {
      const stageInfo = await lstat(stage);
      if ((stageInfo.mode & 0o700) !== 0o700) await chmod(stage, (stageInfo.mode & 0o7777) | 0o700);
      const managedRoot = path.join(stage, 'migration-assets');
      if (await exists(managedRoot)) {
        const managedInfo = await lstat(managedRoot);
        if ((managedInfo.mode & 0o700) !== 0o700) await chmod(managedRoot, (managedInfo.mode & 0o7777) | 0o700);
      }
    }
    for (const entry of roots) {
      const destination = path.join(stage, 'migration-assets', entry.id);
      if (await exists(destination)) {
        await makeWritableTree(destination);
        await rm(destination, { recursive: true, force: true });
      }
      captured.set(entry.id, await snapshotSidecars(entry, destination, referenced.get(entry.id), report));
    }
  }
  return {
    directory: extra ? stage : standard,
    extra,
    identities: [...new Set([settings.identity, metadataDirectory(original, type), override].filter(text))],
    roots,
    captured,
  };
}
export async function activateMetadata(target: string, type: ExchangeEndpoint, effective: string | null | undefined, unused: string) {
  const dir = metadataDirectory(target, type),
    setting = await readSetting(target, type);
  if (effective && path.resolve(effective) !== path.resolve(dir)) {
    const build = path.dirname(target);
    if (path.basename(target) !== 'target' || path.basename(build) !== 'build' ||
      !/^\.mm-exchange-[0-9a-f]{32}$/u.test(path.basename(path.dirname(build))) ||
      effective !== path.join(build, 'template-metadata') || await directory(effective) !== effective)
      throw new Error('Expected the private metadata stage of this exchange');
    if (await exists(dir)) await rename(dir, unused);
    await mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
    await rename(effective, dir);
  }
  if (setting.setting)
    await writeFile(setting.file, rebaseSystemConfiguration(setting.bytes, { MetadataPath: '' }));
}
// Only path-bearing asset fields participate. Main media file identities remain in the mount contract.
export async function projectAssetRows(rows: ExchangeRows, assets: AssetProjection, report: ExchangeReport,
  remembered: Readonly<Record<string, string>> = {}, store?: CatalogStore) {
  const mapped = new CatalogOverlay(rows, store),
    paths = { ...remembered },
    changes = store ? catalogList<ExchangeChange>(store) : [] as ExchangeChange[];
  const libraryRoots = new Set(assets.libraryRoots ?? []);
  for (const [key, row] of rows) {
    if (
      key.startsWith('item/') &&
      typeof row.Path === 'string' &&
      pathApi(row.Path).isAbsolute(row.Path) &&
      typeof row.type === 'string' && row.type.endsWith('.AggregateFolder') &&
      pathApi(row.Path).basename(row.Path).toLowerCase() === 'root'
    )
      libraryRoots.add(row.Path);
  }
  for (const [key, row] of rows) {
    if (!key.startsWith('item/')) continue;
    const result: ExchangeRow = { ...row },
      fields: string[] = [];
    const rowType = typeof row.type === 'string' ? row.type : '';
    const rowPath = typeof row.Path === 'string' ? row.Path : '';
    if (
      !row.Path &&
      assets.targetLibrary &&
      path.isAbsolute(assets.targetLibrary) &&
      /\.(?:AggregateFolder|UserRootFolder)$/u.test(rowType)
    ) {
      result.Path = rowType.endsWith('.UserRootFolder')
        ? path.join(assets.targetLibrary, 'default')
        : assets.targetLibrary;
      fields.push('Path');
    }
    if (
      assets.targetLibrary &&
      path.isAbsolute(assets.targetLibrary) &&
      rowType.endsWith('.CollectionFolder') &&
      (!rowPath || !pathApi(rowPath).isAbsolute(rowPath)) &&
      !/^%RootFolderPath%/iu.test(rowPath) &&
      typeof row.Name === 'string' &&
      !/[\\/:\x00-\x1f]/u.test(row.Name) &&
      !['.', '..', ''].includes(row.Name)
    ) {
      result.Path = path.join(assets.targetLibrary, 'default', row.Name);
      fields.push('Path');
    }
    if (typeof row.Path === 'string' && assets.targetLibrary) {
      const token = /^%RootFolderPath%(?:[\\/](.*))?$/iu.exec(row.Path);
      let rel = token ? (token[1] ?? '').replaceAll('\\', '/') : null;
      for (const root of libraryRoots) rel ??= relativeTo(root, row.Path);
      if (rel != null) {
        if (rel && rel.split('/').some((s) => !s || s === '.' || s === '..' || /[:\\]/u.test(s)))
          throw new Error('Invalid collection folder path');
        result.Path = rel
          ? assets.targetLibrary + path.sep + rel.split('/').join(path.sep)
          : assets.targetLibrary;
        if (result.Path !== row.Path) fields.push('Path');
      }
    }
    for (const [field, property] of [
      ['Images', 'Path'],
      ['Chapters', 'ImagePath'],
      ['Streams', 'Path'],
    ] as const) {
      const source = row[field];
      if (!Array.isArray(source)) throw new TypeError('Expected native asset entries for ' + field);
      const entries: readonly unknown[] = source;
      const projected: Record<string, unknown>[] = [];
      const output: Record<string, unknown> = result;
      output[field] = projected;
      for (const sub of entries) {
        if (!record(sub)) throw new TypeError('Expected a native asset entry');
        const raw = sub[property];
        if (!raw || (field === 'Streams' && !sub.IsExternal)) {
          projected.push(sub);
          continue;
        }
        if (typeof raw !== 'string') {
          report('external', 'item', key.slice(5), field, 'retained a non-text file reference');
          projected.push(sub);
          continue;
        }
        let rel: string | null | undefined;
        const virtual = /^%MetadataPath%[\\/](.+)$/iu.exec(raw);
        if (virtual) rel = virtual[1].replaceAll('\\', '/');
        const identity = assetIdentity(row.Path, raw);
        for (const root of assets.identities) rel ??= relativeTo(root, identity);
        const location = rel == null && declaredLocation(assets.roots, identity);
        if (location) {
          const { root, name } = location;
          const actual = assets.captured.get(root.id)?.get(assetKey(root, name));
          if (actual) rel = 'migration-assets/' + root.id + '/' + actual;
          else if (!Object.hasOwn(paths, identity))
            report('missing', 'item', key.slice(5), field, 'referenced file unavailable in ' + root.id + ': ' + name);
        }
        if (rel == null && Object.hasOwn(paths, identity)) rel = paths[identity];
        if (rel == null && !location && assets.reviewedLibraries?.length) {
          const mounted = await mountedAsset(assets.reviewedLibraries, identity, field === 'Streams' ? sub : undefined);
          if (mounted) {
            if (mounted !== 'mounted') {
              report('missing', 'item', key.slice(5), field, (mounted === 'unpaired'
                ? 'paired subtitle unavailable: ' : 'referenced file unavailable on media mount: ') + identity);
              projected.push(sub);
            } else {
              if (raw !== identity && !fields.includes(field)) fields.push(field);
              projected.push({ ...sub, [property]: identity });
            }
            continue;
          }
        }
        if (rel == null) {
          if (!location) report('external', 'item', key.slice(5), field, 'file reference retained: ' + raw);
          projected.push(sub);
          continue;
        }
        if (!rel || rel.split('/').some((s) => !s || s === '.' || s === '..' || /[:\\]/u.test(s)))
          throw new Error('Invalid relative metadata asset: ' + rel);
        const targetPath = '%MetadataPath%' + path.sep + rel.split('/').join(path.sep);
        if (!(await lstat(path.join(assets.directory, rel)).then(stat => stat.isFile(), (error: unknown) => {
          if (failureProperty(error, 'code') === 'ENOENT' || failureProperty(error, 'code') === 'ENOTDIR') return false;
          throw error;
        })))
          report('missing', 'item', key.slice(5), field, rel);
        if (field === 'Streams') {
          const pair = companionSubtitle(rel, sub);
          if (pair && !(await hasSubtitleCompanion(path.join(assets.directory, pair))))
            report('missing', 'item', key.slice(5), field, 'paired subtitle unavailable: ' + pair);
        }
        if (raw !== targetPath) {
          paths[identity] = rel;
          if (!fields.includes(field)) fields.push(field);
        }
        projected.push({ ...sub, [property]: targetPath });
      }
    }
    if (fields.length) {
      mapped.set(key, result);
      changes.push({ key, value: result, fields });
    }
  }
  return { rows: changes.length ? mapped : rows, paths, changes };
}
