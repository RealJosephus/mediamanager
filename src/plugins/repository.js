import { createHash } from 'node:crypto';
import { mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';
import { parseConfigurationVersion } from '../core/configuration-xml.js';
import { md5Guid } from '../core/identity.js';
import { safeOutboundFetch } from '../metadata/outbound-fetch.js';
import { readArchiveBytes, readZipDirectory, zipEntryDataRange } from '../storage/zip-directory.js';
import { inspectPackage, inspectPackageFiles, physicalDirectory, validPluginId } from './package.js';

const archiveLimit = 32 * 1024 * 1024;
const builtinUrl = 'mediamanager://plugins/bundled';
const failure = (status, message) => Object.assign(new Error(message), { status });
const cancelledInstallation = () => failure(409, 'The plugin installation was cancelled.');
export const pluginGuid = id => md5Guid('MediaManager.NodePlugin/' + id);
const numericVersion = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/u;
export function nativePluginVersion(version) {
  const numeric = typeof version === 'string' ? version.split('-')[0] : '';
  return numericVersion.test(numeric) && numeric.split('.').every(part => Number(part) <= 2147483647) ? numeric : null;
}
function descending(a, b) {
  const av = a.split('.').map(Number), bv = b.split('.').map(Number);
  for (let i = 0; i < 4; i++) {
    const difference = (bv[i] ?? 0) - (av[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}
function compatible(targetAbi, serverVersion) {
  if (!targetAbi) return true;
  const target = parseConfigurationVersion(targetAbi);
  return target !== null && descending(target, serverVersion) >= 0;
}
const text = value => typeof value === 'string' ? value : '';
const author = manifest => text(manifest.author?.name ?? manifest.author);
export function pluginManifest(manifest, status, hasImage) {
  const declaration = manifest.mediamanager;
  return { category: text(declaration.category), changelog: text(declaration.changelog), description: text(manifest.description),
    guid: pluginGuid(declaration.id), name: declaration.name, overview: text(declaration.overview ?? manifest.description),
    owner: author(manifest), targetAbi: text(declaration.targetAbi), timestamp: declaration.timestamp ?? '0001-01-01T00:00:00',
    version: manifest.version, status, autoUpdate: false, imagePath: hasImage ? declaration.imagePath : null,
    assemblies: [] };
}

async function download(request, url, maxBytes, origin, signal) {
  const response = await request(url, { signal, allowedOrigins: [origin] });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw failure(502, 'The plugin repository request failed or exceeded its byte limit.');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    bytes += chunk.length;
    if (bytes > maxBytes) throw failure(502, 'The plugin repository response exceeded its byte limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

function packageInfo(id, fields) {
  return { name: fields.name, guid: pluginGuid(id), description: text(fields.description), overview: text(fields.overview),
    owner: text(fields.owner), category: text(fields.category), imageUrl: null, versions: [] };
}
function releaseInfo(version, repository, sourceUrl, checksum, { changelog, timestamp, targetAbi } = {}) {
  return { version, VersionNumber: version, changelog: text(changelog), targetAbi: text(targetAbi), sourceUrl, checksum,
    timestamp: text(timestamp) || null, repositoryName: repository.Name ?? '', repositoryUrl: repository.Url };
}
async function localPackages(directory, repository, signal) {
  const root = await physicalDirectory(directory), results = [];
  for (const entry of (await readdir(root, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    signal.throwIfAborted();
    if (!entry.isDirectory()) continue;
    const source = path.join(root, entry.name);
    let inspected;
    try { inspected = await inspectPackage(source); }
    catch (error) { if (error instanceof TypeError || error instanceof SyntaxError || error.code === 'ENOENT') continue; throw error; }
    const { manifest, digest } = inspected, declaration = manifest.mediamanager;
    if (nativePluginVersion(manifest.version) !== manifest.version) continue;
    const info = pluginManifest(manifest, 'Active', inspected.hasImage);
    results.push({ id: declaration.id, info: packageInfo(declaration.id, info), localSource: source,
      version: releaseInfo(manifest.version, repository, pathToFileURL(source).href, digest, declaration) });
  }
  return results;
}
async function remotePackages(request, repository, signal) {
  const url = new URL(repository.Url);
  if (!['https:', 'http:'].includes(url.protocol)) return [];
  const bytes = await download(request, url.href, 4 * 1024 * 1024, url.origin, signal);
  const packages = JSON.parse(bytes.toString('utf8')), results = [];
  if (!Array.isArray(packages)) throw new TypeError('Expected a plugin repository package list.');
  for (const pkg of packages) {
    const id = pkg?.mediamanager?.id;
    // Native .NET archives have no Node SDK declaration.
    if (!validPluginId(id) || !pkg.name || typeof pkg.name !== 'string' || !Array.isArray(pkg.versions)) continue;
    if (pkg.guid && (typeof pkg.guid !== 'string' || pkg.guid.replaceAll('-', '').toLowerCase() !== pluginGuid(id).replaceAll('-', ''))) continue;
    for (const release of pkg.versions) {
      if (typeof release?.version !== 'string' || nativePluginVersion(release.version) !== release.version
        || typeof release.checksum !== 'string' || !/^[a-f0-9]{64}$/iu.test(release.checksum) || typeof release.sourceUrl !== 'string'
        || release.targetAbi && (typeof release.targetAbi !== 'string' || !/^\d+(?:\.\d+){1,3}$/u.test(release.targetAbi))) continue;
      let source;
      try { source = new URL(release.sourceUrl, url); } catch { continue; }
      if (source.protocol !== url.protocol || source.origin !== url.origin || source.username || source.password) continue;
      results.push({ id, info: packageInfo(id, pkg), origin: url.origin,
        version: releaseInfo(release.version, repository, source.href, release.checksum.toLowerCase(), release) });
    }
  }
  return results;
}

async function inspectArchive(bytes, signal) {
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
        const unixType = entry.hostSystem === 3 ? (entry.attributes >>> 16) & 0o170000 : 0;
        if (unixType && unixType !== (entry.isDirectory ? 0o040000 : 0o100000) || entry.attributes & 0x400)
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
  #running = new Map();
  #nameLookups = new Map();
  #lifetime = new AbortController();
  constructor(host, { request = safeOutboundFetch } = {}) { this.host = host; this.request = request; }
  async #entries(repositories, signal, serverVersion) {
    signal = AbortSignal.any([signal, this.#lifetime.signal]);
    signal.throwIfAborted();
    const results = [];
    if (this.host.preinstalled && !repositories?.some(repository => repository?.Url === builtinUrl && !repository.Enabled)) {
      for (const item of await localPackages(this.host.preinstalled, { Name: 'MediaManager', Url: builtinUrl }, signal)) results.push(item);
    }
    for (const repository of repositories ?? []) {
      signal.throwIfAborted();
      if (!repository?.Enabled || !repository.Url || repository.Url === builtinUrl) continue;
      try {
        const url = new URL(repository.Url);
        const found = url.protocol === 'file:' ? await localPackages(fileURLToPath(url), repository, signal)
          : await remotePackages(this.request, repository, AbortSignal.any([signal, AbortSignal.timeout(15000)]));
        for (const item of found) results.push(item);
      } catch (error) { signal.throwIfAborted(); this.host.onError(error); }
    }
    return results.filter(entry => compatible(entry.version.targetAbi, serverVersion));
  }
  async list(repositories, signal = new AbortController().signal, serverVersion = '13.0.0') {
    const packages = new Map();
    for (const { id, info, version } of await this.#entries(repositories, signal, serverVersion)) {
      if (!packages.has(id)) packages.set(id, info);
      packages.get(id).versions.push(version);
    }
    return [...packages.values()].map(pkg => ({ ...pkg, versions: pkg.versions.sort((a, b) => descending(a.version, b.version)) }));
  }
  async install(repositories, { name, guid, version, repositoryUrl, serverVersion = '13.0.0' }, signal = new AbortController().signal) {
    this.#lifetime.signal.throwIfAborted();
    const find = async current => {
      const selected = (await this.#entries(repositories, current, serverVersion)).filter(entry =>
        (guid ? entry.info.guid === guid : entry.info.name.toLowerCase() === name.toLowerCase())
        && (!version || entry.version.version === version) && (!repositoryUrl || entry.version.repositoryUrl === repositoryUrl))
        .sort((a, b) => descending(a.version.version, b.version.version))[0];
      if (!selected) throw failure(404, 'Compatible Node plugin package not found.');
      return selected;
    };
    let byName;
    if (!guid) {
      // The client may know the GUID it cancels while an install requested
      // solely by name is still resolving that identity from repositories.
      const cancellations = new Set(), lookup = find(signal);
      this.#nameLookups.set(cancellations, lookup);
      try {
        byName = await lookup;
        if (cancellations.has(byName.info.guid)) throw cancelledInstallation();
      } finally { this.#nameLookups.delete(cancellations); }
    }
    const key = guid ?? byName.info.guid;
    this.#lifetime.signal.throwIfAborted();
    if (this.#running.has(key)) throw failure(409, 'The plugin installation is already in progress.');
    const controller = new AbortController(), admitted = AbortSignal.any([signal, this.#lifetime.signal, controller.signal, AbortSignal.timeout(120000)]);
    const operation = (async () => {
      const selected = byName ?? await find(admitted);
      const release = selected.version;
      let inspected;
      if (selected.localSource) {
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
      if (!compatible(inspected.manifest.mediamanager.targetAbi, serverVersion))
        throw failure(400, 'The downloaded Node plugin requires an incompatible server version.');
      await this.host.installRelease(inspected, admitted);
    })();
    this.#running.set(key, { controller, operation });
    try { await operation; } finally { this.#running.delete(key); }
  }
  cancel(id) {
    this.#running.get(id)?.controller.abort(cancelledInstallation());
    for (const cancellations of this.#nameLookups.keys()) cancellations.add(id);
  }
  async close() {
    this.#lifetime.abort(failure(503, 'The plugin host is closing.'));
    await Promise.allSettled([...this.#nameLookups.values(), ...Array.from(this.#running.values(), value => value.operation)]);
  }
}
