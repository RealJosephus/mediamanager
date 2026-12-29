import { createHash } from 'node:crypto';
import { mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';
import { parseConfigurationVersion } from '../core/configuration-xml.js';
import { md5Guid } from '../core/identity.js';
import { failureProperty } from '../core/operation-failure.js';
import { safeOutboundFetch } from '../metadata/outbound-fetch.js';
import { readArchiveBytes, readZipDirectory, zipEntryDataRange } from '../storage/zip-directory.js';
import { imageType, inspectPackage, inspectPackageFiles, physicalDirectory, validPluginId, nativePluginVersion } from './package.js';
import type { InspectedPluginPackage, StoredPluginManifest } from './package.js';

type CatalogRequest = typeof safeOutboundFetch;
export interface PluginRepository {
  Name?: string | null;
  Url?: string | null;
  Enabled?: boolean;
}

export type PluginRepositories = readonly (PluginRepository | null | undefined)[] | null | undefined;
type RepositoryLocation = PluginRepository & { Url: string };

export type InstalledSelection = {
  digest: string;
  enabled: boolean;
  /** null pins a directory installation with no repository grant. */
  updates?: { source: string; enabled: boolean } | null;
  /** Internal recheck at activation after an unattended download. */
  automatic?: { source: string; admitted(): boolean };
};
export interface PluginInstallSelection {
  name?: string | null;
  guid?: string | null;
  installationId?: string;
  version?: string | null;
  repositoryUrl?: string | null;
  checksum?: string;
  catalogOwner?: string;
  /** A client without a repository selector cannot choose between distinct builds of the same version. */
  requireUniqueBuild?: boolean;
  /** null pins an absent installation. Omitted for ordinary Jellyfin requests. */
  installed?: InstalledSelection | null;
  retained?: boolean;
  serverVersion?: string;
}

interface CatalogHost {
  preinstalled?: string | false | null;
  onError(error: unknown): unknown;
  retainsSettings(id: string): boolean;
  installRelease(inspected: InspectedPluginPackage, signal: AbortSignal, installed?: InstalledSelection | null,
    options?: { installation: InstallationInfo; source: string; retained?: boolean }): Promise<{ enabled: boolean }>;
}

interface InstallationReceipt extends InstalledSelection {
  id: string;
  guid: string;
  version: string;
}

interface CatalogRelease {
  name?: string;
  owner?: string;
  source?: string;
  version: string;
  VersionNumber: string;
  changelog: string;
  targetAbi: string;
  sourceUrl: string;
  checksum: string;
  timestamp: string | null;
  repositoryName: string;
  repositoryUrl: string;
}

export interface CatalogPackage {
  NodePackage?: { id: string; retained: boolean };
  name: string;
  guid: string;
  description: string;
  overview: string;
  owner: string;
  category: string;
  imageUrl: string | null;
  versions: CatalogRelease[];
}

export interface InstallationInfo {
  Guid: string;
  Name: string;
  Version: string;
  Changelog: string;
  Checksum: string;
  PackageInfo: Omit<CatalogPackage, 'versions'> & {
    versions: Omit<CatalogRelease, 'sourceUrl' | 'repositoryUrl'>[];
  };
}

export type PackageEvent =
  | { type: 'PackageInstalling' | 'PackageInstallationCancelled' | 'PackageInstallationFailed'
      | 'PackageInstallationCompleted' | 'PluginUpdateInstalled'; data: InstallationInfo }
  | { type: 'PackageUninstalled'; data: { Id: string; Name: string; Version: string; Description: string;
      ConfigurationFileName: null; CanUninstall: boolean; HasImage: boolean; Status?: string } };

type CatalogEntry = { id: string; info: CatalogPackage; version: CatalogRelease } &
  ({ localSource: string; origin?: never } | { origin: string; localSource?: never });

const archiveLimit = 32 * 1024 * 1024;
export const builtinUrl = 'mediamanager://plugins/bundled';
const bundledRepository = { Name: 'MediaManager', Url: builtinUrl, Enabled: true };
function bundledEnabled(repositories: PluginRepositories) {
  const rows = repositories?.filter(row => row?.Url === builtinUrl);
  return !rows?.length || rows.length === 1 && !!rows[0]?.Enabled;
}
// An archive may have its own URL and the repository may have credentials.
// Persist only the identity of the exact catalog that supplied this release.
export const repositoryIdentity = (address: string) => createHash('sha256').update(address).digest('hex');
export function updateRepository(repositories: PluginRepositories, source: string) {
  if (source === repositoryIdentity(builtinUrl)) return bundledEnabled(repositories) ? builtinUrl : undefined;
  const matches = (repositories ?? []).filter(row => row?.Url && repositoryIdentity(row.Url) === source);
  const location = matches.length === 1 && matches[0]?.Enabled ? matches[0].Url : undefined;
  if (!location || !URL.canParse(location)) return;
  const url = new URL(location);
  if (url.protocol === 'https:' || url.protocol === 'file:') return location;
}
export function updateAddress(repositories: PluginRepositories, source: string) {
  const location = updateRepository(repositories, source);
  if (!location) return null;
  const url = new URL(location);
  url.username = url.password = url.search = url.hash = '';
  return url.href;
}
const failure = (status: number, message: string) => Object.assign(new Error(message), { status });
const cancelledInstallation = () => failure(409, 'The plugin installation was cancelled.');
export const pluginGuid = (id: string) => md5Guid('MediaManager.NodePlugin/' + id);
export function pluginActivationPath(id: string, version: unknown, enabled: boolean) {
  const numeric = nativePluginVersion(version);
  if (!numeric) throw new TypeError('An installed numeric plugin version is required.');
  return '/Plugins/' + pluginGuid(id) + '/' + numeric + '/' + (enabled ? 'Enable' : 'Disable');
}
function descending(a: string, b: string) {
  const av = a.split('.').map(Number), bv = b.split('.').map(Number);
  for (let i = 0; i < 4; i++) {
    const difference = (bv[i] ?? 0) - (av[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}
export function newerPluginReleases(packages: readonly CatalogPackage[],
  installed: readonly { Id: string; Version: string | null }[]) {
  const versions = new Map(installed.map(row => [row.Id, row.Version]));
  return packages.flatMap(pkg => {
    const current = versions.get(pkg.guid);
    if (!current) return [];
    const releases = pkg.versions.filter(release => descending(release.version, current) < 0);
    return releases.length ? [{ ...pkg, versions: releases }] : [];
  });
}
export function compatiblePluginAbi(targetAbi: unknown, serverVersion = '13.0.0') {
  if (!targetAbi) return true;
  const target = parseConfigurationVersion(targetAbi);
  return target !== null && descending(target, serverVersion) >= 0;
}
const text = (value: unknown) => typeof value === 'string' ? value : '';
const author = (manifest: StoredPluginManifest) => {
  const author: Readonly<Record<string, unknown>> = Object(manifest.author);
  return text(author.name ?? manifest.author);
};
export function pluginManifest(manifest: StoredPluginManifest, status: string | undefined, hasImage: unknown) {
  const declaration = manifest.mediamanager;
  return { category: text(declaration.category), changelog: text(declaration.changelog), description: text(manifest.description),
    guid: pluginGuid(declaration.id), name: declaration.name, overview: text(declaration.overview ?? manifest.description),
    owner: author(manifest), targetAbi: text(declaration.targetAbi), timestamp: declaration.timestamp ?? '0001-01-01T00:00:00',
    version: manifest.version, status, autoUpdate: false, imagePath: hasImage ? declaration.imagePath : null,
    assemblies: [] };
}

async function download(request: CatalogRequest, url: string, maxBytes: number, origin: string, signal: AbortSignal) {
  const response = await request(url, { signal, allowedOrigins: [origin] });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw failure(502, 'The plugin repository request failed or exceeded its byte limit.');
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    bytes += chunk.length;
    if (bytes > maxBytes) throw failure(502, 'The plugin repository response exceeded its byte limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

function publicImage(value: unknown, repository: URL) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[?#\r\n\t]/u.test(value)) return null;
  try {
    const url = new URL(value, repository);
    if (url.protocol === repository.protocol && url.origin === repository.origin && !url.username && !url.password
      && !url.search && !url.hash && url.href.length <= 4096) return url.href;
  } catch { /* An optional image cannot invalidate a release. */ }
  return null;
}

// Use only the bytes read during inspection. Never publish a server file
// path or open another file named by a catalog after inspection.
function localImages() {
  let remaining = 4 * 1024 * 1024;
  return (inspected: InspectedPluginPackage) => {
    if (!inspected.hasImage || !remaining) return null;
    const image = inspected.manifest.mediamanager.imagePath;
    const type = imageType(image), bytes = inspected.files.find(file => file.name === image)?.bytes;
    if (!type || !bytes?.length || bytes.length > 256 * 1024) return null;
    const url = 'data:' + type + ';base64,' + bytes.toString('base64');
    if (url.length > remaining) return null;
    remaining -= url.length;
    return url;
  };
}

function packageInfo(id: string, name: string, fields: Readonly<Record<string, unknown>>, imageUrl: string | null = null): CatalogPackage {
  return { name, guid: pluginGuid(id), description: text(fields.description), overview: text(fields.overview),
    owner: text(fields.owner), category: text(fields.category), imageUrl, versions: [] };
}
function releaseInfo(version: string, repository: RepositoryLocation, sourceUrl: string, checksum: string,
  { changelog, timestamp, targetAbi }: Readonly<Record<string, unknown>> = {}): CatalogRelease {
  return { version, VersionNumber: version, changelog: text(changelog), targetAbi: text(targetAbi), sourceUrl, checksum,
    timestamp: text(timestamp) || null, repositoryName: repository.Name ?? '', repositoryUrl: repository.Url };
}

// Installation notifications reach every administrator device. Neither an
// archive URL nor a repository URL is needed to identify or cancel an install.
function installationInfo(info: CatalogPackage, release: CatalogRelease): InstallationInfo {
  const { version, VersionNumber, changelog, targetAbi, checksum, timestamp, repositoryName } = release;
  return { Guid: info.guid, Name: info.name, Version: version, Changelog: changelog, Checksum: checksum,
    PackageInfo: { ...info, imageUrl: null, versions: [{ version, VersionNumber, changelog, targetAbi, checksum, timestamp, repositoryName }] } };
}

export function directoryInstallation(manifest: InspectedPluginPackage['manifest'], digest: string) {
  const info = pluginManifest(manifest, undefined, false);
  return installationInfo(packageInfo(manifest.mediamanager.id, manifest.mediamanager.name, info),
    releaseInfo(nativePluginVersion(manifest.version)!, { Url: '' }, '', digest, info));
}
export function localRepositoryPath(url: URL): string {
  if (url.hostname || url.pathname.startsWith('//')) throw new TypeError('Local plugin repositories require a file URL on this host.');
  return fileURLToPath(url);
}

async function localPackages(directory: string, repository: RepositoryLocation, signal: AbortSignal,
  image?: ReturnType<typeof localImages>): Promise<CatalogEntry[]> {
  const root = await physicalDirectory(directory), results: CatalogEntry[] = [];
  for (const entry of (await readdir(root, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    signal.throwIfAborted();
    if (!entry.isDirectory()) continue;
    const source = path.join(root, entry.name);
    let inspected;
    try { inspected = await inspectPackage(source); }
    catch (error) { if (error instanceof TypeError || error instanceof SyntaxError || failureProperty(error, 'code') === 'ENOENT') continue; throw error; }
    const { manifest, digest } = inspected, declaration = manifest.mediamanager;
    const version = nativePluginVersion(manifest.version);
    if (version === null || version !== manifest.version) continue;
    const info = pluginManifest(manifest, 'Active', inspected.hasImage);
    results.push({ id: declaration.id, info: packageInfo(declaration.id, declaration.name, info, image?.(inspected)), localSource: source,
      version: releaseInfo(version, repository, pathToFileURL(source).href, digest, declaration) });
  }
  return results;
}
async function remotePackages(request: CatalogRequest, repository: RepositoryLocation, signal: AbortSignal): Promise<CatalogEntry[]> {
  const url = new URL(repository.Url);
  if (!['https:', 'http:'].includes(url.protocol)) return [];
  const bytes = await download(request, url.href, 4 * 1024 * 1024, url.origin, signal);
  const parsed: unknown = JSON.parse(bytes.toString('utf8')), results: CatalogEntry[] = [];
  if (!Array.isArray(parsed)) throw new TypeError('Expected a plugin repository package list.');
  const packages: readonly unknown[] = parsed;
  for (const entry of packages) {
    const pkg: Readonly<Record<string, unknown>> = Object(entry);
    const declaration: Readonly<Record<string, unknown>> = Object(pkg.mediamanager);
    const id = declaration.id;
    // Native .NET archives have no Node SDK declaration.
    if (!validPluginId(id) || !pkg.name || typeof pkg.name !== 'string' || !Array.isArray(pkg.versions)) continue;
    if (pkg.guid && (typeof pkg.guid !== 'string' || pkg.guid.replaceAll('-', '').toLowerCase() !== pluginGuid(id).replaceAll('-', ''))) continue;
    const releases: readonly unknown[] = pkg.versions;
    const imageUrl = publicImage(pkg.imageUrl, url);
    for (const raw of releases) {
      const release: Readonly<Record<string, unknown>> = Object(raw);
      if (typeof release.version !== 'string' || nativePluginVersion(release.version) !== release.version
        || typeof release.checksum !== 'string' || !/^[a-f0-9]{64}$/iu.test(release.checksum) || typeof release.sourceUrl !== 'string'
        || release.targetAbi && (typeof release.targetAbi !== 'string' || !/^\d+(?:\.\d+){1,3}$/u.test(release.targetAbi))) continue;
      let source;
      try { source = new URL(release.sourceUrl, url); } catch { continue; }
      if (source.protocol !== url.protocol || source.origin !== url.origin || source.username || source.password) continue;
      results.push({ id, info: packageInfo(id, pkg.name, pkg, imageUrl), origin: url.origin,
        version: releaseInfo(release.version, repository, source.href, release.checksum.toLowerCase(), release) });
    }
  }
  return results;
}

async function inspectArchive(bytes: Buffer, signal: AbortSignal) {
  const temporary = await mkdtemp(path.join(await realpath(os.tmpdir()), 'mediamanager-plugin-'));
  try {
    const filename = path.join(temporary, 'package.zip');
    await writeFile(filename, bytes, { flag: 'wx', mode: 0o600, signal });
    const file = await open(filename, 'r');
    try {
      const { entries } = readZipDirectory(file.fd, bytes.length, { maxEntries: 4096, includeAttributes: true });
      const names = new Set(), files = [];
      let total = 0;
      for (const entry of entries) {
        signal.throwIfAborted();
        const name = entry.isDirectory ? entry.key.slice(0, -1) : entry.key, parts = name.split('/');
        const attributes = entry.attributes ?? 0;
        const unixType = entry.hostSystem === 3 ? (attributes >>> 16) & 0o170000 : 0;
        if (unixType && unixType !== (entry.isDirectory ? 0o040000 : 0o100000) || attributes & 0x400)
          throw failure(400, 'Plugin archives may contain only ordinary files and directories.');
        if (parts.length > 32 || parts.some(part => !part || part.startsWith('.') || /[\\:<>"|?*\x00-\x1f]|[. ]$/u.test(part)
          || /^(?:node_modules|con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(part)) || names.has(name.toLowerCase())) {
          throw failure(400, 'The Node plugin archive contains an invalid or duplicate path.');
        }
        names.add(name.toLowerCase());
        if (entry.isDirectory) continue;
        total += entry.size;
        if (total > archiveLimit || entry.flags & 1 || ![0, 8].includes(entry.method)) throw failure(400, 'Unsupported or oversized Node plugin archive.');
        const { start } = zipEntryDataRange(file.fd, entry, bytes.length);
        const packed = readArchiveBytes(file.fd, start, entry.compressedSize, bytes.length);
        const content = entry.method === 0 ? packed : inflateRawSync(packed, { maxOutputLength: Math.max(1, entry.size) });
        if (content.length !== entry.size || crc32(content) !== entry.crc32) throw failure(400, 'Invalid Node plugin archive member.');
        files.push({ name, bytes: content });
      }
      return inspectPackageFiles(files);
    } finally { await file.close(); }
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

export class PluginCatalog {
  #observers = new Set<(event: PackageEvent) => unknown>();
  #running = new Map<string, { controller: AbortController; operation: Promise<InstallationReceipt>; installationId?: string }>();
  #nameLookups = new Map<Set<string>, Promise<CatalogEntry>>();
  #lifetime = new AbortController();
  declare readonly host: CatalogHost;
  declare readonly request: CatalogRequest;
  constructor(host: CatalogHost, { request = safeOutboundFetch }: { request?: CatalogRequest } = {}) { this.host = host; this.request = request; }
  subscribe(observer: (event: PackageEvent) => unknown) {
    this.#observers.add(observer);
    return () => { this.#observers.delete(observer); };
  }
  async announce(event: PackageEvent) {
    for (const observer of this.#observers) {
      try { await observer(structuredClone(event)); }
      catch (error) {
        // A notification failure cannot roll back a committed package or
        // replace the actual installation error returned to the caller.
        try { await this.host.onError(error); } catch { /* Best effort diagnostics. */ }
      }
    }
  }
  repositories(configured: PluginRepositories) {
    const rows = configured ?? [];
    if (!this.host.preinstalled || rows.some(row => row?.Url === builtinUrl)) return rows;
    return [{ ...bundledRepository }, ...rows];
  }
  async #entries(repositories: PluginRepositories, signal: AbortSignal, serverVersion: string, source?: string,
    image?: ReturnType<typeof localImages>) {
    signal = AbortSignal.any([signal, this.#lifetime.signal]);
    signal.throwIfAborted();
    const results: CatalogEntry[] = [];
    const rows = this.repositories(repositories);
    const bundled = bundledEnabled(rows) && this.host.preinstalled;
    for (const repository of rows) {
      signal.throwIfAborted();
      if (!repository?.Enabled || !repository.Url) continue;
      if (source && repositoryIdentity(repository.Url) !== source) continue;
      if (repository.Url === builtinUrl) {
        if (bundled) {
          for (const item of await localPackages(bundled, { ...repository, Url: builtinUrl }, signal, image)) results.push(item);
        }
        continue;
      }
      try {
        const url = new URL(repository.Url);
        const location = { ...repository, Url: repository.Url };
        const found = url.protocol === 'file:' ? await localPackages(localRepositoryPath(url), location, signal, image)
          : await remotePackages(this.request, location, AbortSignal.any([signal, AbortSignal.timeout(15000)]));
        for (const item of found) results.push(item);
      } catch (error) {
        signal.throwIfAborted();
        if (source) throw error;
        this.host.onError(error);
      }
    }
    return results.filter(entry => compatiblePluginAbi(entry.version.targetAbi, serverVersion));
  }
  async list(repositories: PluginRepositories, signal: AbortSignal = new AbortController().signal, serverVersion = '13.0.0', source?: string,
    includeNodeDetails = false) {
    const packages = new Map<string, CatalogPackage>();
    for (const { id, info, version } of await this.#entries(repositories, signal, serverVersion, source, localImages())) {
      const pkg = packages.get(id) ?? (includeNodeDetails
        ? { ...info, NodePackage: { id, retained: this.host.retainsSettings(id) } } : info);
      packages.set(id, pkg);
      // Catalogs can describe the same plugin differently. Never attribute a
      // release from another repository to the first catalog's publisher.
      pkg.versions.push(includeNodeDetails ? { ...version, name: info.name, owner: info.owner,
        source: repositoryIdentity(version.repositoryUrl) } : version);
    }
    return [...packages.values()].map(pkg => ({ ...pkg, versions: pkg.versions.sort((a, b) => descending(a.version, b.version)) }));
  }
  async install(repositories: PluginRepositories, { name, guid, installationId, version, repositoryUrl, checksum, catalogOwner, installed, retained,
    requireUniqueBuild, serverVersion = '13.0.0' }: PluginInstallSelection,
    signal: AbortSignal = new AbortController().signal) {
    this.#lifetime.signal.throwIfAborted();
    if (installationId && !guid) throw failure(400, 'A scoped installation requires a package GUID.');
    if (retained !== undefined && installed !== null) throw failure(400, 'Only an absent installation can have retained settings.');
    if (catalogOwner !== undefined && (!name || installed === undefined)) throw failure(400, 'A publisher requires a reviewed installation.');
    if (installed !== undefined && (!guid || !checksum)) throw failure(400, 'A reviewed installation requires a package GUID and checksum.');
    const matches = (entry: CatalogEntry) => {
      if (guid) return entry.info.guid === guid;
      if (name == null) throw new TypeError(`Cannot read properties of ${name} (reading 'toLowerCase')`);
      return entry.info.name.toLowerCase() === name.toLowerCase();
    };
    const find = async (current: AbortSignal) => {
      const candidates = (await this.#entries(repositories, current, serverVersion, installed?.automatic?.source)).filter(entry =>
        matches(entry)
        && (!version || entry.version.version === version) && (!repositoryUrl || entry.version.repositoryUrl === repositoryUrl))
        .sort((a, b) => descending(a.version.version, b.version.version));
      const selected = candidates[0];
      if (checksum !== undefined && (candidates.length !== 1 || selected?.version.checksum !== checksum))
        throw failure(409, 'The reviewed plugin release is no longer available or unique.');
      if (!selected) throw failure(404, 'Compatible Node plugin package not found.');
      if (catalogOwner !== undefined && (selected.info.name !== name || selected.info.owner !== catalogOwner))
        throw failure(409, 'The reviewed plugin name or publisher changed.');
      if (requireUniqueBuild && candidates.some(other => other.version.version === selected.version.version
        && (other.id !== selected.id || other.version.checksum !== selected.version.checksum))) {
        throw failure(409, 'Choose a repository for this plugin version.');
      }
      return selected;
    };
    let byName: CatalogEntry | undefined, key: string;
    if (!guid) {
      // The client may know the GUID it cancels while an install requested
      // solely by name is still resolving that identity from repositories.
      const cancellations = new Set<string>(), lookup = find(signal);
      this.#nameLookups.set(cancellations, lookup);
      try {
        byName = await lookup;
        if (cancellations.has(byName.info.guid)) throw cancelledInstallation();
        key = guid ?? byName.info.guid;
      } finally { this.#nameLookups.delete(cancellations); }
    } else key = guid;
    this.#lifetime.signal.throwIfAborted();
    if (this.#running.has(key)) throw failure(409, 'The plugin installation is already in progress.');
    const controller = new AbortController(), admitted = AbortSignal.any([signal, this.#lifetime.signal, controller.signal, AbortSignal.timeout(120000)]);
    let announcement: InstallationInfo | undefined;
    // Reserve the cancellation slot before notifying an administrator, even
    // when the release was already resolved by name.
    const operation = Promise.resolve().then(async () => {
      const selected = byName ?? await find(admitted);
      const release = selected.version;
      announcement = installationInfo(selected.info, release);
      await this.announce({ type: 'PackageInstalling', data: announcement });
      admitted.throwIfAborted();
      let inspected;
      if (selected.localSource !== undefined) {
        inspected = await inspectPackage(selected.localSource);
        if (inspected.digest !== release.checksum) throw failure(409, 'The plugin repository package changed.');
      } else {
        const bytes = await download(this.request, release.sourceUrl, archiveLimit, selected.origin, admitted);
        if (createHash('sha256').update(bytes).digest('hex') !== release.checksum) throw failure(400, 'The plugin archive checksum differs.');
        inspected = await inspectArchive(bytes, admitted);
      }
      admitted.throwIfAborted();
      if (inspected.manifest.mediamanager.id !== selected.id || inspected.manifest.version !== release.version)
        throw failure(400, 'The downloaded Node plugin identity or version differs from the repository.');
      if (!compatiblePluginAbi(inspected.manifest.mediamanager.targetAbi, serverVersion))
        throw failure(400, 'The downloaded Node plugin requires an incompatible server version.');
      const applied = await this.host.installRelease(inspected, admitted, installed,
        { installation: announcement, source: repositoryIdentity(release.repositoryUrl), retained });
      // The catalog checksum can describe an archive. Report the installed
      // package bytes and activation decision from this mutation only.
      return { id: selected.id, guid: selected.info.guid, version: release.version,
        digest: inspected.digest, enabled: applied.enabled };
    }).catch(async (error: unknown) => {
      if (announcement) {
        const cancelled = controller.signal.aborted || signal.aborted || this.#lifetime.signal.aborted;
        await this.announce({ type: cancelled ? 'PackageInstallationCancelled' : 'PackageInstallationFailed', data: announcement });
      }
      throw error;
    });
    this.#running.set(key, { controller, operation, installationId });
    try { return await operation; } finally { this.#running.delete(key); }
  }
  cancel(id: string | undefined, installationId?: string) {
    if (id === undefined) return;
    if (installationId) {
      // An old browser tab must never cancel a later install of the same
      // package, or an unrelated by-name lookup that has not resolved yet.
      const current = this.#running.get(id);
      if (current?.installationId !== installationId) throw failure(409, 'This installation is no longer active.');
      current.controller.abort(cancelledInstallation());
      return;
    }
    this.#running.get(id)?.controller.abort(cancelledInstallation());
    for (const cancellations of this.#nameLookups.keys()) cancellations.add(id);
  }
  async close() {
    this.#lifetime.abort(failure(503, 'The plugin host is closing.'));
    await Promise.allSettled([...this.#nameLookups.values(), ...Array.from(this.#running.values(), value => value.operation)]);
  }
}
