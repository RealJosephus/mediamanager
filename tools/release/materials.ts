import type { Readable } from 'node:stream';
import type { MaterialPin } from './cargo-graph-types.ts';
import { failureProperty } from '../../src/core/operation-failure.ts';
import type { ChildProcessByStdio } from 'node:child_process';
import type { PathLike } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { completeMitText, completeZlibText, parseSpdxClauses, resolveDependencyLicenseTexts, type PackageLicense } from './license-texts.ts';
import { detachedProcessGroup, stopOwnedProcessTree } from '../owned-process.ts';

type NativePackages = typeof import('./source-materials/native-packages.json');
type BuildOffer = typeof import('./source-materials/source-offer.json');
type RecipeCatalog = typeof import('./source-materials/recipe-fragments.json');
export type FileEntry = Awaited<ReturnType<typeof tree>>[number];
type FileIndex = ReadonlyMap<string, FileEntry>;
type GitSource = Pick<NativePackages['canvas'], 'repository' | 'candidate' | 'commitReceipt' | 'trees' | 'files' | 'completeDirectories'>;
type BuildLogs = Map<number, { source: BuildOffer['sources'][number]; text: string }>;
type ProducerLog = Pick<BuildOffer['sources'][number], 'repository' | 'runId' | 'jobId' | 'candidate'
  | 'runReceipt' | 'jobReceipt' | 'archive' | 'rawLog'>;
type SharpRelease = typeof import('./source-materials/sharp-0.35.5/catalog.json');
interface LockedPackage {
  version?: string; link?: boolean; resolved?: string; integrity?: string; license?: string;
  os?: string[]; cpu?: string[]; optional?: boolean; optionalDependencies?: Record<string, string>;
}
interface PackageLock { packages: Record<string, LockedPackage> }
type OfferPin = { path?: string; filename?: string; bytes?: number; sha256?: string };
interface ProjectOffer {
  archive?: OfferPin; sourceManifest?: OfferPin; localModifications?: OfferPin; license?: OfferPin;
  runtimeSourceArchive?: OfferPin; buildReceipt?: OfferPin; buildSourceOffer?: OfferPin;
  archives?: OfferPin[]; licenses?: OfferPin[]; runtime?: OfferPin[]; patch?: { after: OfferPin };
  buildRecord?: MaterialPin; limitations?: string[];
}

const slash = (value: string) => value.split(path.sep).join('/');
export const json = async (filename: string) => JSON.parse(await readFile(filename, 'utf8'));
export const writeJson = (filename: PathLike | FileHandle, value: unknown) => writeFile(filename, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });

export function inside(root: string, filename: string) {
  const relative = path.relative(path.resolve(root), path.resolve(filename));
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('Expected a path strictly inside the release directory.');
  }
  return slash(relative);
}

export async function createReleaseDirectory(root: string, output: string) {
  root = await realpath(root); output = path.resolve(output);
  const parent = path.join(root, '.test-output'); await mkdir(parent, { recursive: true });
  if (await realpath(parent) !== parent) throw new Error('Release output parent is redirected.');
  if (path.dirname(output) !== parent) throw new Error('Release output must be a new direct child of .test-output.');
  inside(parent, output); await mkdir(output, { recursive: false });
  return parent;
}

export async function fileIdentity(filename: string) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(filename)) { hash.update(chunk); bytes += chunk.length; }
  return { bytes, sha256: hash.digest('hex') };
}

export async function tree(root: string, prefix = '', skip: (relative: string) => boolean = () => false) {
  const entries: Array<{ path: string; kind: 'link'; target: string; bytes?: never; sha256?: never } | { bytes: number; sha256: string; path: string; kind?: never; target?: never }> = [];
  async function visit(relative: string) {
    if (skip(slash(relative))) return;
    const filename = path.join(root, relative), info = await lstat(filename);
    inside(root, filename);
    if (info.isSymbolicLink()) {
      const target = await realpath(filename); inside(root, target);
      entries.push({ path: slash(relative), kind: 'link', target: slash(path.relative(path.dirname(filename), target)) });
    } else if (info.isDirectory()) {
      for (const name of (await readdir(filename)).sort()) await visit(path.join(relative, name));
    } else if (info.isFile()) entries.push({ path: slash(relative), ...await fileIdentity(filename) });
    else throw new Error('Unsupported release member: ' + relative);
  }
  if (prefix) await visit(prefix);
  else for (const name of (await readdir(root)).sort()) await visit(name);
  return entries;
}

export async function verifyFiles(root: string, expected: FileEntry[], { prefix = '', skip }: { prefix?: string; skip?: (relative: string) => boolean } = {}) {
  const actual = await tree(root, prefix, skip);
  const byPath = (a: { path: string }, b: { path: string }) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  if (!isDeepStrictEqual(actual.toSorted(byPath), expected.toSorted(byPath))) throw new Error('Release file membership or bytes changed.');
}

export async function copyRegular(root: string, destination: string, names: string[]) {
  for (const name of names) {
    const source = path.join(root, name), target = path.join(destination, name);
    inside(root, source); inside(destination, target);
    if (!(await lstat(source)).isFile() || await realpath(source) !== path.resolve(source)) {
      throw new Error('Expected an ordinary release source file: ' + name);
    }
    await mkdir(path.dirname(target), { recursive: true }); await copyFile(source, target);
  }
}

export async function removeOwned(root: PathLike, filename: string) {
  inside(await realpath(root), path.resolve(filename));
  await rm(filename, { recursive: true, force: true });
}

function collect(child: ChildProcessByStdio<null, Readable, Readable>, { timeoutMs = 10 * 60 * 1000 }: { timeoutMs?: number } = {}) {
  return new Promise<string>((resolve, reject) => {
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    let stdout = '', stderr = '', stdoutBytes = 0, failure: Error, finishStopping: ReturnType<typeof stopOwnedProcessTree> | undefined;
    const stop = (error: Error) => {
      if (failure) return;
      failure = error;
      finishStopping = stopOwnedProcessTree(child);
    };
    const timer = timeoutMs > 0 ? setTimeout(() => stop(new Error(`${path.basename(child.spawnfile)} timed out after ${timeoutMs}ms.`)), timeoutMs) : null;
    timer?.unref?.();
    child.stdout.on('data', (chunk: string | ArrayBufferLike | NodeJS.ArrayBufferView<ArrayBufferLike>) => {
      if (failure) return;
      stdoutBytes += Buffer.byteLength(chunk);
      if (stdoutBytes > 16 * 1024 * 1024) return stop(new Error('Command output exceeds the complete-output limit.'));
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: unknown) => { stderr = (stderr + chunk).slice(-1024 * 1024); });
    function settle() {
      clearTimeout(timer ?? undefined);
      finishStopping?.();
      finishStopping = undefined;
    }
    child.once('error', error => { settle(); reject(failure ?? error); });
    child.once('close', (code, signal) => {
      settle();
      if (failure) return reject(failure);
      if (code === 0 && !signal) return resolve(stdout);
      reject(new Error(`${path.basename(child.spawnfile)} failed (${signal ?? code}): ${stderr || stdout}`));
    });
  });
}

const allowedToolEnvironmentKeys = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
]);

export function minimalToolEnv(source: { PATH?: string; NODE_OPTIONS?: string; NPM_CONFIG_REGISTRY?: string; npm_config_offline?: string; npm_execpath?: string; MEDIAMANAGER_POSTGRES?: string; TEMP?: string } = process.env, extra = {}) {
  const result: Partial<Record<string, string>> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (allowedToolEnvironmentKeys.has(key.toUpperCase())) result[key] = value;
  }
  return { ...result, ...extra };
}

/** @param {readonly string[]} args @param {{ cwd?: string; env?: NodeJS.ProcessEnv }} [options] */
export function nodeCommand(args: readonly string[], { cwd, env = process.env }: { cwd?: string; env?: ReturnType<typeof minimalToolEnv> } = {}) {
  return collect(spawn(process.execPath, args, { cwd, env, detached: detachedProcessGroup, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));
}

export function gitCommand(args: readonly string[], { cwd }: { cwd?: string } = {}) {
  return collect(spawn('git', args, { cwd, detached: detachedProcessGroup, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));
}

export async function npmCli() {
  const candidates = [
    { filename: path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), fromEnv: false },
    { filename: path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'), fromEnv: false },
    { filename: process.env.npm_execpath, fromEnv: true },
  ];
  for (const { filename, fromEnv } of candidates) {
    if (!filename) continue;
    try {
      if (!(await stat(filename)).isFile()) continue;
      if (fromEnv && path.basename(await realpath(filename)) !== 'npm-cli.js') continue;
      return filename;
    } catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
  }
  throw new Error('Node.js with its npm CLI is required.');
}

export async function install(root: string, cache: string, work: string, offline = false) {
  await mkdir(work, { recursive: true });
  const config = path.join(work, 'npmrc'), globalConfig = path.join(work, 'global-npmrc');
  await writeFile(config, '', { flag: 'wx' }); await writeFile(globalConfig, '', { flag: 'wx' });
  const cli = await npmCli();
  const env = minimalToolEnv(process.env);
  await nodeCommand([cli, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund',
    '--cache', cache, '--userconfig', config, '--globalconfig', globalConfig, ...(offline ? ['--offline'] : [])], { cwd: root, env });
  return (await nodeCommand([cli, '--version', '--cache', cache,
    '--userconfig', config, '--globalconfig', globalConfig], { cwd: root, env })).trim();
}

export const dependencySkip = (name: string) => name === 'node_modules/.package-lock.json' || name === 'node_modules/.bin'
  || name.includes('/node_modules/.bin');
export const deliverySkip = (name: string) => name === 'release.json' || name === 'node_modules' || name === '.test-output';

export async function dependencyMaterials(root: string, lock: PackageLock, cacheFiles: FileEntry[]) {
  const packages: Array<PackageLicense & { repository?: unknown; componentVersions?: Array<{ path: string; values?: unknown; error?: unknown }> }> = [], manifests = new Map();
  const integrities = new Map<string, string>();
  for (const entry of cacheFiles) {
    const hashes = { sha512: createHash('sha512'), sha384: createHash('sha384'), sha256: createHash('sha256') };
    for await (const chunk of createReadStream(path.join(root, entry.path))) {
      hashes.sha512.update(chunk);
      hashes.sha384.update(chunk);
      hashes.sha256.update(chunk);
    }
    for (const [algorithm, digest] of Object.entries(hashes)) {
      integrities.set(`${algorithm}-${digest.digest('base64')}`, entry.path);
    }
  }
  for (const [name, locked] of Object.entries(lock.packages)) {
    if (!name.startsWith('node_modules/')) continue;
    const directory = path.join(root, name);
    let manifest: Awaited<ReturnType<typeof json>>;
    try { manifest = await json(path.join(directory, 'package.json')); }
    catch (error) { if (failureProperty(error, 'code') === 'ENOENT') continue; throw error; }
    inside(root, await realpath(directory));
    if (!locked.link && manifest.version !== locked.version) throw new Error('Installed package differs from lock: ' + name);
    manifests.set(name, manifest);
    const licenses: Array<string> = [], licenseTexts: Array<string> = [], componentVersions: Array<{ path: string; values?: unknown; error?: unknown }> = [];
    if (locked.link) { licenses.push('LICENSE'); licenseTexts.push('LICENSE'); }
    else {
      const readmeDeclaresZlib = parseSpdxClauses(manifest.license).some(alternatives => alternatives.includes('Zlib'));
      const files = await tree(directory, '', (value) => value === 'node_modules');
      for (const file of files) {
        if (!file.kind && path.basename(file.path).toLowerCase() === 'versions.json') {
          const relative = path.posix.join(name, file.path);
          try { componentVersions.push({ path: relative, values: await json(path.join(root, relative)) }); }
          catch (error) { componentVersions.push({ path: relative, error: failureProperty(error, "message") }); }
        }
        const namedLicense = /(?:^|[._-])(?:licen[cs]e|copying|notices?|copyright|authors)(?:[._-]|$)/iu.test(path.basename(file.path));
        const readme = /^readme(?:[._-].*)?$/iu.test(path.basename(file.path));
        if (file.kind || !namedLicense && !readme) continue;
        const target = path.posix.join('third-party-licenses', name, file.path);
        await mkdir(path.dirname(path.join(root, target)), { recursive: true });
        await copyFile(path.join(directory, file.path), path.join(root, target)); licenses.push(target);
        const licenseFile = /(?:^|[._-])(?:licen[cs]e|copying)(?:[._-]|$)/iu.test(path.basename(file.path))
          && !/\.(?:[cm]?[jt]sx?|map|json|ya?ml|wasm|node|exe|dll)$/iu.test(file.path);
        const readmeLicense = readme && (manifest.license === 'MIT' || readmeDeclaresZlib)
          ? await readFile(path.join(directory, file.path), 'utf8') : '';
        if (licenseFile && file.bytes > 0 || (manifest.license === 'MIT' && completeMitText(readmeLicense))
          || (readmeDeclaresZlib && completeZlibText(readmeLicense))) {
          licenseTexts.push(target);
        }
      }
    }
    const distribution = locked.link ? { workspace: locked.resolved }
      : { url: locked.resolved, integrity: locked.integrity,
        archive: String(locked.integrity ?? '').split(/\s+/u).map(token => integrities.get(token)).find(Boolean) };
    if (!locked.link && !distribution.archive) throw new Error('Locked npm distribution is absent from the supplied cache: ' + name);
    packages.push({ path: name, name: manifest.name, version: manifest.version, license: manifest.license,
      licenses, licenseTexts, distribution, repository: manifest.repository,
      ...(componentVersions.length ? { componentVersions } : {}) });
  }
  return { packages, unavailableLicenseTexts: await resolveDependencyLicenseTexts(root, packages, manifests) };
}

function requirePinnedMember(entries: FileIndex, relative: string, pin: { bytes?: number; sha256?: string } = {}) {
  const actual = entries.get(relative);
  if (!actual || actual.kind || pin.bytes !== undefined && actual.bytes !== pin.bytes
    || pin.sha256 !== undefined && actual.sha256 !== pin.sha256) throw new Error('Source material is missing or changed: ' + relative);
}

async function recipeFragmentMaterials(root: string, directory: string, entries: FileIndex, pin: MaterialPin, logs: BuildLogs) {
  if (!pin?.path) throw new Error('Recipe source catalog is missing.');
  requirePinnedMember(entries, path.posix.join(directory, pin.path), pin);
  const catalog: RecipeCatalog = await json(path.join(root, directory, pin.path));
  const sources = new Map();
  const readReceipt = async (receipt: MaterialPin) => {
    requirePinnedMember(entries, path.posix.join(directory, receipt.path), receipt);
    return await json(path.join(root, directory, receipt.path));
  };
  for (const source of catalog.sources) {
    if (sources.has(source.id)) throw new Error('Recipe source identity is duplicated: ' + source.id);
    const commit: typeof import('./source-materials/recipes/canvas/commit.json') = await readReceipt(source.commitReceipt), tree: typeof import('./source-materials/recipes/canvas/tree.json') = await readReceipt(source.treeReceipt);
    const api = 'https://api.github.com/repos/' + source.repository;
    if (commit.sha !== source.candidate.commit || commit.tree.sha !== source.candidate.tree
      || commit.url !== `${api}/git/commits/${source.candidate.commit}`
      || tree.sha !== source.candidate.tree || tree.url !== `${api}/git/trees/${source.candidate.tree}` || tree.truncated) {
      throw new Error('Recipe Git source identity changed: ' + source.id);
    }
    const evidence = source.evidence;
    if (!evidence.logAnchors.length) throw new Error('Recipe source has no observed build evidence: ' + source.id);
    for (const anchor of evidence.logAnchors) {
      const observed = logs.get(anchor.jobId);
      if (!observed || !observed.text.includes(anchor.text)) throw new Error('Recipe build-log observation changed: ' + source.id);
      if (evidence.kind === 'observed-checkout' && (observed.source.repository !== source.repository
        || !isDeepStrictEqual(observed.source.candidate, source.candidate))) {
        throw new Error('Recipe checkout differs from its observed build: ' + source.id);
      }
    }
    if (evidence.kind === 'downloaded-release-tag-source') {
      const { tagReceipt, releaseReceipt, asset, downloadUrl } = evidence;
      if (!tagReceipt || !releaseReceipt || !asset || !downloadUrl) throw new Error('Recipe release-tag receipt is incomplete: ' + source.id);
      const tag: typeof import('./source-materials/sharp-native-notices/components/expat/ref.json') = await readReceipt(tagReceipt), release: typeof import('./source-materials/recipes/libvips-win64-mxe/release.json') = await readReceipt(releaseReceipt);
      const assets = release.assets.filter((asset: { browser_download_url: unknown }) => asset.browser_download_url === evidence.downloadUrl);
      if (tag.ref !== 'refs/tags/' + evidence.tag || tag.object.type !== 'commit' || tag.object.sha !== source.candidate.commit
        || tag.url !== `${api}/git/refs/tags/${evidence.tag}` || release.tag_name !== evidence.tag
        || release.html_url !== `https://github.com/${source.repository}/releases/tag/${evidence.tag}`
        || assets.length !== 1 || Object.entries(asset).some(([key, value]) => Reflect.get(assets[0], key) !== value)
        || !evidence.logAnchors.some(anchor => anchor.text.includes(downloadUrl))) {
        throw new Error('Recipe release-tag association changed: ' + source.id);
      }
    } else if (evidence.kind !== 'observed-checkout') throw new Error('Unknown recipe source evidence: ' + source.id);
    const upstreamFiles = new Map(tree.tree.map(member => [member.path, member] as const)), files = new Map();
    for (const file of source.files) {
      requirePinnedMember(entries, path.posix.join(directory, file.path), file);
      const member = upstreamFiles.get(file.upstreamPath), bytes = await readFile(path.join(root, directory, file.path));
      const gitBlob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      if (!member || member.type !== 'blob' || !['100644', '100755'].includes(member.mode)
        || member.sha !== file.gitBlob || member.size !== bytes.length || gitBlob !== file.gitBlob
        || file.url !== `https://raw.githubusercontent.com/${source.repository}/${source.candidate.commit}/${file.upstreamPath}`
        || files.has(file.upstreamPath)) throw new Error('Recipe Git blob changed: ' + file.upstreamPath);
      files.set(file.upstreamPath, bytes);
    }
    sources.set(source.id, files);
  }
  for (const patch of catalog.patches) {
    requirePinnedMember(entries, path.posix.join(directory, patch.path), patch);
    if (!/^[a-f0-9]{40}$/u.test(patch.revision) || !patch.url.includes('/' + patch.revision)
      || !sources.get(patch.source)?.get(patch.upstreamPath)?.toString('utf8').includes(patch.url)) {
      throw new Error('Patch source differs from its recorded recipe: ' + patch.path);
    }
  }
  return catalog;
}

export function sourceArchiveMembers(archive: Uint8Array, expected: readonly MaterialPin[]) {
  const limit = expected.reduce((bytes, member) => bytes + Math.ceil(member.bytes / 512) * 512
    + 1536 + Buffer.byteLength(member.path), 10240);
  const raw = gunzipSync(archive, { maxOutputLength: limit }), members = new Map<string, Buffer<ArrayBuffer>>();
  const text = (value: Buffer<ArrayBuffer>) => value.toString('utf8').split('\0')[0];
  let offset = 0, longName: ReturnType<typeof text> | undefined;
  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512);
    if (header.every(value => value === 0)) break;
    const prefix = text(header.subarray(345, 500)), name = text(header.subarray(0, 100));
    const filename = longName ?? (prefix ? prefix + '/' + name : name), size = text(header.subarray(124, 136)).trim();
    const bytes = Number.parseInt(size, 8), start = offset + 512;
    if (!/^[0-7]+$/u.test(size) || !Number.isSafeInteger(bytes) || start + bytes > raw.length) {
      throw new Error('Unsupported published source member: ' + filename);
    }
    // The locked libavif-sys crate uses GNU long-name headers for nineteen paths.
    if (header[156] === 76 && longName === undefined) {
      longName = text(raw.subarray(start, start + bytes));
      offset = start + Math.ceil(bytes / 512) * 512;
      continue;
    }
    // The original Git source archive has a global PAX comment and an explicit root directory.
    if (header[156] === 103 || header[156] === 53 && bytes === 0) {
      if (longName !== undefined) throw new Error('Unsupported published source member: ' + filename);
      offset = start + Math.ceil(bytes / 512) * 512;
      continue;
    }
    if (![0, 48].includes(header[156]) || members.has(filename)) throw new Error('Unsupported published source member: ' + filename);
    members.set(filename, raw.subarray(start, start + bytes));
    longName = undefined;
    offset = start + Math.ceil(bytes / 512) * 512;
  }
  if (longName !== undefined || offset + 1024 > raw.length || raw.subarray(offset).some(value => value !== 0)) throw new Error('Published source archive is incomplete.');
  const actual = [...members].map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }));
  const byPath = (a: { path: string }, b: { path: string }) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  if (!isDeepStrictEqual(actual.toSorted(byPath), expected.toSorted(byPath))) throw new Error('Published source catalog differs from the locked archive.');
  return members;
}

export function cargoString(block: string | undefined, key: string): string | undefined {
  for (const line of block?.split(/\r?\n/u) ?? []) {
    const field = /^\s*([a-z][a-z0-9_-]*)\s*=\s*("(?:[^"\\]|\\.)*")\s*$/u.exec(line);
    if (field?.[1] === key) return JSON.parse(field[2]);
  }
}

async function cargoSourceMaterials(root: string, directory: string, entries: FileIndex, cargo: NativePackages['canvas']['cargo'], ownerFiles: ReadonlyMap<string, Buffer>) {
  const lock = ownerFiles.get(cargo.lockFile);
  if (cargo.lockFile !== 'Cargo.lock' || !lock) throw new Error('Native Cargo source lock is not held by its original Canvas source.');
  const packages = lock.toString('utf8').split(/^\[\[package\]\]\r?$/mu).slice(1);
  for (const source of cargo.crates) {
    const locked = packages.filter((block) => cargoString(block, 'name') === source.name && cargoString(block, 'version') === source.version);
    requirePinnedMember(entries, path.posix.join(directory, source.registry.receipt.path), source.registry.receipt);
    const response: typeof import('./source-materials/cargo/mimalloc-safe/registry-version.json') = await json(path.join(root, directory, source.registry.receipt.path)), metadata = response.version;
    if (locked.length !== 1 || cargoString(locked[0], 'source') !== source.source
      || source.source !== 'registry+https://github.com/rust-lang/crates.io-index'
      || metadata.crate !== source.name || metadata.num !== source.version || metadata.checksum !== cargoString(locked[0], 'checksum')
      || source.registry.url !== `https://crates.io/api/v1/crates/${source.name}/${encodeURIComponent(source.version)}`
      || metadata.dl_path !== `/api/v1/crates/${source.name}/${source.version}/download`
      || source.archive.url !== `https://static.crates.io/crates/${source.name}/${source.name}-${source.version}.crate`) {
      throw new Error('Published Cargo source registry differs from the original Canvas lock: ' + source.name);
    }
    requirePinnedMember(entries, path.posix.join(directory, source.archive.path), source.archive);
    const archive = await readFile(path.join(root, directory, source.archive.path));
    if (archive.length !== metadata.crate_size || createHash('sha256').update(archive).digest('hex') !== cargoString(locked[0], 'checksum')) {
      throw new Error('Published Cargo source archive differs from its original Cargo.lock checksum: ' + source.name);
    }
    const members = sourceArchiveMembers(archive, source.members), prefix = source.name + '-' + source.version + '/';
    const manifest = members.get(prefix + 'Cargo.toml')?.toString('utf8').split(/^\[package\]\r?$/mu)[1]?.split(/^\[/mu)[0];
    if (cargoString(manifest, 'name') !== source.name || cargoString(manifest, 'version') !== source.version
      || source.vcs.member !== prefix + '.cargo_vcs_info.json'
      || !isDeepStrictEqual(JSON.parse(members.get(source.vcs.member)?.toString('utf8') ?? 'null'), source.vcs.value)) {
      throw new Error('Published Cargo package or VCS identity changed: ' + source.name);
    }
    for (const notice of source.notices) {
      requirePinnedMember(entries, path.posix.join(directory, notice.path), notice);
      if (!members.get(notice.member)?.equals(await readFile(path.join(root, directory, notice.path)))) {
        throw new Error('Published Cargo notice differs from its archive member: ' + notice.member);
      }
    }
    if (source.repositoryNotice) {
      const related = source.repositoryNotice;
      if (related.candidate.commit !== source.vcs.value.git.sha1 || cargoString(manifest, 'repository') !== `https://github.com/${related.repository}`) {
        throw new Error('Cargo repository notice differs from its published VCS base: ' + source.name);
      }
      await gitSourceMaterials(root, directory, entries, related);
    }
  }
}

async function gitSourceMaterials(root: string, directory: string, entries: FileIndex, source: GitSource) {
  const readReceipt = async (receipt: MaterialPin) => {
    requirePinnedMember(entries, path.posix.join(directory, receipt.path), receipt);
    return await json(path.join(root, directory, receipt.path));
  };
  const api = 'https://api.github.com/repos/' + source.repository;
  const commit: typeof import('./source-materials/recipes/canvas/commit.json') = await readReceipt(source.commitReceipt), trees = new Map<string, typeof import('./source-materials/recipes/canvas/tree.json')>();
  for (const tree of source.trees) {
    const receipt: typeof import('./source-materials/recipes/canvas/tree.json') = await readReceipt(tree.receipt);
    if (receipt.truncated || receipt.url !== `${api}/git/trees/${receipt.sha}` || trees.has(tree.prefix)) throw new Error('Native recipe Git tree changed.');
    trees.set(tree.prefix, receipt);
  }
  const rootTree = trees.get('');
  if (commit.sha !== source.candidate.commit || commit.tree.sha !== source.candidate.tree
    || commit.url !== `${api}/git/commits/${source.candidate.commit}` || rootTree?.sha !== source.candidate.tree) {
    throw new Error('Native recipe Git source identity changed.');
  }
  for (const [prefix, receipt] of trees) {
    if (prefix && !rootTree.tree.some((member: { path: unknown; type: string; sha: unknown }) => member.path === prefix && member.type === 'tree' && member.sha === receipt.sha)) {
      throw new Error('Native recipe Git subtree differs from its source commit: ' + prefix);
    }
  }
  const files = new Map<string, Buffer<ArrayBuffer>>();
  for (const file of source.files) {
    requirePinnedMember(entries, path.posix.join(directory, file.path), file);
    const bytes = await readFile(path.join(root, directory, file.path));
    const tree = [...trees].toSorted((a, b) => b[0].length - a[0].length)
      .find(([prefix]) => !prefix || file.upstreamPath.startsWith(prefix + '/'));
    if (!tree) throw new Error('Git source path has no recorded tree: ' + file.upstreamPath);
    const relative = tree[0] ? file.upstreamPath.slice(tree[0].length + 1) : file.upstreamPath;
    const member = tree[1].tree.find((member: { path: unknown }) => member.path === relative);
    const gitBlob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (!member || member.type !== 'blob' || !['100644', '100755'].includes(member.mode) || member.size !== bytes.length
      || member.sha !== file.gitBlob || gitBlob !== file.gitBlob || files.has(file.upstreamPath)
      || file.url !== `https://raw.githubusercontent.com/${source.repository}/${source.candidate.commit}/${file.upstreamPath}`) {
      throw new Error('Native recipe Git blob changed: ' + file.upstreamPath);
    }
    files.set(file.upstreamPath, bytes);
  }
  for (const prefix of source.completeDirectories) {
    const tree = trees.get(prefix), held = [...files.keys()].filter(name => !prefix || name.startsWith(prefix + '/'))
      .map(name => prefix ? name.slice(prefix.length + 1) : name);
    if (!tree || tree.tree.some((member: { type: string }) => member.type !== 'blob')
      || !isDeepStrictEqual(held.toSorted(), tree.tree.map(member => member.path).toSorted())) {
      throw new Error('Native source directory is incomplete: ' + (prefix || '.'));
    }
  }
  return { rootTree, files };
}

async function gitlabSourceMaterials(root: string, directory: string, entries: FileIndex, source: NativePackages['sharpNativeNotices']['cairo']['source']) {
  const read = async (pin: MaterialPin) => {
    requirePinnedMember(entries, path.posix.join(directory, pin.path), pin);
    return await readFile(path.join(root, directory, pin.path));
  };
  const repository = new URL(source.repository);
  const api = repository.origin + '/api/v4/projects/' + encodeURIComponent(repository.pathname.slice(1));
  const tag = JSON.parse((await read(source.tagReceipt)).toString('utf8')), tagObject = await read(source.tagObject), commit = await read(source.commitObject);
  const identity = (kind: string, bytes: NonSharedBuffer | Buffer<ArrayBuffer>) => createHash('sha1').update(`${kind} ${bytes.length}\0`).update(bytes).digest('hex');
  const tagHeader = new Map(tagObject.toString('utf8').split('\n\n')[0].split('\n').map(line => {
    const space = line.indexOf(' '); return [line.slice(0, space), line.slice(space + 1)] as const;
  }));
  if (source.tagReceipt.url !== `${api}/repository/tags/${encodeURIComponent(source.versionRef)}`
    || tag.name !== source.versionRef || tag.commit.id !== source.candidate.commit
    || tag.commit.web_url !== `${source.repository}/-/commit/${source.candidate.commit}`
    || identity('tag', tagObject) !== tag.target || tagHeader.get('tag') !== source.versionRef
    || tagHeader.get('type') !== 'commit' || tagHeader.get('object') !== source.candidate.commit
    || identity('commit', commit) !== source.candidate.commit || !commit.toString('utf8').startsWith(`tree ${source.candidate.tree}\n`)) {
    throw new Error('Native GitLab release source identity changed.');
  }
  const members = [];
  for (const receipt of source.rootTreeReceipts) {
    const url = new URL(receipt.url);
    if (url.origin + url.pathname !== `${api}/repository/tree` || url.searchParams.get('ref') !== source.candidate.commit) {
      throw new Error('Native GitLab root tree source changed.');
    }
    members.push(...JSON.parse((await read(receipt)).toString('utf8')));
  }
  const treeName = (member: { name: unknown; type: string }) => Buffer.from(member.name + (member.type === 'tree' ? '/' : ''));
  const tree = Buffer.concat(members.toSorted((a, b) => Buffer.compare(treeName(a), treeName(b))).map(member => Buffer.concat([
    Buffer.from(member.mode.replace(/^0+/u, '') + ' ' + member.name + '\0'), Buffer.from(member.id, 'hex'),
  ])));
  if (identity('tree', tree) !== source.candidate.tree) throw new Error('Native GitLab root tree identity changed.');
  for (const file of source.files) {
    const raw = await read(file), metadata = JSON.parse((await read(file.metadata)).toString('utf8'));
    const member = members.find(member => member.path === file.upstreamPath);
    if (!member || member.type !== 'blob' || member.mode !== '100644' || member.id !== file.gitBlob
      || identity('blob', raw) !== file.gitBlob || metadata.blob_id !== file.gitBlob || metadata.file_path !== file.upstreamPath
      || metadata.ref !== source.candidate.commit || metadata.commit_id !== source.candidate.commit || metadata.size !== raw.length
      || metadata.content_sha256 !== createHash('sha256').update(raw).digest('hex') || metadata.encoding !== 'base64'
      || !Buffer.from(metadata.content, 'base64').equals(raw)
      || file.metadata.url !== `${api}/repository/files/${encodeURIComponent(file.upstreamPath)}?ref=${source.candidate.commit}`
      || file.url !== `${source.repository}/-/raw/${source.candidate.commit}/${file.upstreamPath}`) {
      throw new Error('Native GitLab original source blob changed: ' + file.upstreamPath);
    }
  }
}

async function sharpNativeNoticeMaterials(root: string, directory: string, entries: FileIndex, group: NativePackages['sharpNativeNotices'],
  lock: PackageLock, recipes: RecipeCatalog, verifyInstalled: boolean) {
  const readReceipt = async (receipt: MaterialPin) => {
    requirePinnedMember(entries, path.posix.join(directory, receipt.path), receipt);
    return await json(path.join(root, directory, receipt.path));
  };
  const recipe = recipes.sources.find((source) => source.id === group.recipe.sourceId);
  const recipeFile = (name: unknown) => recipe?.files.find((file) => file.upstreamPath === name);
  const versionsFile = recipeFile(group.recipe.versionFile), buildFile = recipeFile(group.recipe.buildFile);
  if (!versionsFile || !buildFile) throw new Error('Sharp notice recipe source is missing.');
  const versionsText = await readFile(path.join(root, directory, versionsFile.path), 'utf8');
  const build = await readFile(path.join(root, directory, buildFile.path), 'utf8');
  const versions = new Map([...versionsText.matchAll(/^(VERSION_[A-Z0-9_]+)=([^\r\n]+)\r?$/gmu)].map(match => [match[1], match[2]] as const));
  const expand = (template: string) => template.replace(/\$\{(VERSION_[A-Z0-9_]+)(?:\/\/\.\/([_-]))?\}/gu, (match: string, name: string, separator?: string) => {
    const version = versions.get(name);
    return version === undefined ? match : separator ? version.replaceAll('.', separator) : version;
  });
  const checkRecipe = (component: { downloadTemplate: string; versionVariable: string; version: string | undefined; refTemplate: string; source: { versionRef: string; }; name: string; }) => {
    const download = expand(component.downloadTemplate);
    if (versions.get(component.versionVariable) !== component.version || !build.includes(component.downloadTemplate)
      || !component.downloadTemplate.includes(component.refTemplate) || expand(component.refTemplate) !== component.source.versionRef
      || download.includes('${')) {
      throw new Error('Sharp constituent notice differs from the original version recipe: ' + component.name);
    }
    return download;
  };
  for (const component of group.components) {
    const source = component.source, api = 'https://api.github.com/repos/' + source.repository;
    const download = checkRecipe(component);
    if (!download.startsWith(`https://github.com/${source.repository}/`)) throw new Error('Sharp constituent recipe repository changed: ' + component.name);
    const reference: typeof import('./source-materials/sharp-native-notices/components/expat/ref.json') = await readReceipt(source.refReceipt);
    if (reference.ref !== 'refs/tags/' + source.versionRef || reference.url !== `${api}/git/refs/tags/${source.versionRef}`) {
      throw new Error('Sharp constituent notice release ref changed: ' + component.name);
    }
    let target = reference.object;
    for (const receipt of source.tagReceipts) {
      const tag: typeof import('./source-materials/sharp-native-notices/components/expat/tag-70a0d4b01f2b6af4ec3d851ad2b399752f531ff8.json') = await readReceipt(receipt);
      if (target.type !== 'tag' || target.sha !== tag.sha || target.url !== tag.url || tag.url !== `${api}/git/tags/${tag.sha}`) {
        throw new Error('Sharp constituent notice annotated tag changed: ' + component.name);
      }
      target = tag.object;
    }
    if (target.type !== 'commit' || target.sha !== source.candidate.commit || target.url !== `${api}/git/commits/${source.candidate.commit}`) {
      throw new Error('Sharp constituent notice release commit changed: ' + component.name);
    }
    const { files } = await gitSourceMaterials(root, directory, entries, source);
    if (component.archive) {
      const checksumRecipe = recipes.sources.find((source) => source.id === component.recipeChecksum.sourceId)
        ?.files.find((file) => file.upstreamPath === component.recipeChecksum.upstreamPath);
      if (!checksumRecipe) throw new Error('Sharp source archive checksum recipe is missing.');
      const checksumText = await readFile(path.join(root, directory, checksumRecipe.path), 'utf8');
      requirePinnedMember(entries, path.posix.join(directory, component.archive.path), component.archive);
      const archive = await readFile(path.join(root, directory, component.archive.path));
      if (component.archive.url !== download
        || checksumText.match(/^\$\(PKG\)_VERSION\s*:=\s*(\S+)\s*$/mu)?.[1] !== component.version
        || checksumText.match(/^\$\(PKG\)_GH_CONF\s*:=\s*(\S+)\s*$/mu)?.[1] !== source.repository + '/tags'
        || checksumText.match(/^\$\(PKG\)_CHECKSUM\s*:=\s*([a-f0-9]{64})\s*$/mu)?.[1] !== createHash('sha256').update(archive).digest('hex')) {
        throw new Error('Sharp constituent source archive differs from its original recipe: ' + component.name);
      }
      const members = sourceArchiveMembers(archive, component.archive.members);
      for (const file of source.files) {
        const original = files.get(file.upstreamPath);
        if (!original || !members.get(component.archive.root + file.upstreamPath)?.equals(original)) {
          throw new Error('Sharp constituent source differs from its original archive member: ' + file.upstreamPath);
        }
      }
    }
  }
  const cairo = group.cairo;
  if (checkRecipe(cairo) !== cairo.sourceDownload.url) throw new Error('Cairo source download differs from its original recipe.');
  const publisherFile = recipeFile(cairo.publisherNotice.upstreamPath);
  if (!publisherFile) throw new Error('Cairo original publisher notice is missing.');
  const publisher = await readFile(path.join(root, directory, publisherFile.path), 'utf8');
  const publisherTerm = publisher.split(/\r?\n/u).map(line => line.split('|').map(value => value.trim()))
    .find(cells => cells[1] === cairo.name)?.[2];
  if (publisherTerm !== cairo.publisherNotice.term || cairo.publisherLicenseText.license !== cairo.publisherLicense) {
    throw new Error('Cairo original publisher declaration changed.');
  }
  await gitlabSourceMaterials(root, directory, entries, cairo.source);
  requirePinnedMember(entries, path.posix.join(directory, cairo.publisherLicenseText.path), cairo.publisherLicenseText);
  const components = [...group.components, cairo];
  for (const source of group.platforms) {
    if (source.lockPath !== 'node_modules/' + source.name || source.versions.member !== source.lockPath + '/versions.json') {
      throw new Error('Invalid Sharp notice platform entry: ' + source.name);
    }
    const locked = lock.packages[source.lockPath];
    if (verifyInstalled && (!locked || locked.link || locked.version !== source.version || locked.resolved !== source.distribution.url
      || locked.integrity !== source.distribution.integrity || !locked.os?.includes(source.platform)
      || !locked.cpu?.includes(source.architecture))) {
      throw new Error('Sharp notice platform differs from the locked distribution: ' + source.name);
    }
    for (const pin of [source.observation.manifestArchive, source.observation.receipt]) {
      requirePinnedMember(entries, path.posix.join(directory, pin.path), pin);
    }
    const manifestBytes = gunzipSync(await readFile(path.join(root, directory, source.observation.manifestArchive.path)),
      { maxOutputLength: source.observation.manifest.bytes + 1 });
    if (manifestBytes.length !== source.observation.manifest.bytes
      || createHash('sha256').update(manifestBytes).digest('hex') !== source.observation.manifest.sha256) {
      throw new Error('Archived Sharp delivery manifest changed: ' + source.name);
    }
    const delivery: {
      candidate: typeof source.observation.candidate;
      dependencies: readonly { path: string; version: string; distribution: { url?: string; integrity?: string } }[];
    } = JSON.parse(manifestBytes.toString('utf8'));
    const archived = delivery.dependencies.find(dependency => dependency.path === source.lockPath);
    if (!isDeepStrictEqual(delivery.candidate, source.observation.candidate)
      || archived?.version !== source.version || archived.distribution.url !== source.distribution.url
      || archived.distribution.integrity !== source.distribution.integrity) {
      throw new Error('Archived Sharp distribution differs from its manifest: ' + source.name);
    }
    const declared: Record<string, string> = await readReceipt(source.versions);
    for (const component of components) {
      if (declared[component.name] !== component.version) throw new Error('Sharp notice version declaration changed: ' + component.name);
    }
    if (verifyInstalled && source.platform === process.platform && source.architecture === process.arch) {
      const installed: { name: string; version: string } = await json(path.join(root, source.lockPath, 'package.json'));
      const actual: Record<string, string> = await json(path.join(root, source.versions.member));
      if (installed.name !== source.name || installed.version !== source.version) throw new Error('Installed Sharp notice package differs from the lock: ' + source.name);
      for (const component of components) {
        if (actual[component.name] !== declared[component.name]) throw new Error('Installed Sharp constituent notice version changed: ' + component.name);
      }
    }
  }
}

async function nativePackageMaterials(root: string, directory: string, entries: FileIndex, pin: MaterialPin,
  recipes: RecipeCatalog, lock: PackageLock, verifyInstalledSharp: boolean) {
  if (!pin?.path) throw new Error('Native npm source catalog is missing.');
  const readReceipt = async (receipt: MaterialPin) => {
    requirePinnedMember(entries, path.posix.join(directory, receipt.path), receipt);
    return await json(path.join(root, directory, receipt.path));
  };
  const catalog: NativePackages = await readReceipt(pin);
  await sharpNativeNoticeMaterials(root, directory, entries, catalog.sharpNativeNotices, lock, recipes, verifyInstalledSharp);
  interface RegistryMetadata {
    name: string; version: string; gitHead?: string; optionalDependencies?: Record<string, string>;
    dist: { integrity: string; tarball: string; attestations?: { url: string } };
  }
  const registry = async (source: { registry: { receipt: MaterialPin; url: string }; lockPath: string; name: string; version: string }) => {
    const metadata: RegistryMetadata = await readReceipt(source.registry.receipt), locked = lock.packages[source.lockPath];
    if (source.lockPath !== 'node_modules/' + source.name || !locked || locked.link || !locked.integrity
      || metadata.name !== source.name || metadata.version !== source.version || locked.version !== source.version
      || metadata.dist.integrity !== locked.integrity || metadata.dist.tarball !== locked.resolved
      || source.registry.url !== `https://registry.npmjs.org/${source.name.replace('/', '%2F')}/${source.version}`) {
      throw new Error('Native npm registry differs from the locked distribution: ' + source.name);
    }
    return { metadata, locked };
  };
  const koffi = catalog.koffi, main = await registry(koffi);
  requirePinnedMember(entries, path.posix.join(directory, koffi.archive.path), koffi.archive);
  const archive = await readFile(path.join(root, directory, koffi.archive.path));
  if ('sha512-' + createHash('sha512').update(archive).digest('base64') !== main.locked.integrity) {
    throw new Error('Published npm source archive differs from the lock: ' + koffi.name);
  }
  const members = sourceArchiveMembers(archive, koffi.members);
  const packageBytes = members.get('package/package.json');
  if (!packageBytes) throw new Error('Published npm source is missing its package manifest.');
  const manifest = JSON.parse(packageBytes.toString('utf8'));
  if (manifest.name !== koffi.name || manifest.version !== koffi.version) throw new Error('Published npm source package identity changed.');
  for (const license of koffi.licenses) {
    requirePinnedMember(entries, path.posix.join(directory, license.path), license);
    if (!members.get(license.member)?.equals(await readFile(path.join(root, directory, license.path)))) {
      throw new Error('Published npm source notice differs from its archive member: ' + license.member);
    }
  }
  for (const source of koffi.optionalDistributions) {
    await registry(source);
    if (manifest.optionalDependencies[source.name] !== source.version || main.metadata.optionalDependencies?.[source.name] !== source.version) {
      throw new Error('Published npm source optional relationship changed: ' + source.name);
    }
  }

  const canvas = catalog.canvas, { rootTree, files } = await gitSourceMaterials(root, directory, entries, canvas);
  for (const link of canvas.gitlinks) {
    if (!rootTree.tree.some((member: { path: unknown; type: string; mode: string; sha: unknown }) => member.path === link.path && member.type === 'commit' && member.mode === '160000' && member.sha === link.commit)) {
      throw new Error('Native recipe Gitlink identity changed: ' + link.path);
    }
  }
  const gitmodules = files.get('.gitmodules');
  if (!gitmodules) throw new Error('Canvas source is missing its .gitmodules file.');
  const modules = gitmodules.toString('utf8').split(/(?=^\[submodule )/mu).map((block) => ({
    path: block.match(/^\s*path\s*=\s*(.+)$/mu)?.[1].trim(),
    url: block.match(/^\s*url\s*=\s*(.+)$/mu)?.[1].trim(),
  }));
  for (const source of catalog.relatedSources) {
    const link = canvas.gitlinks.find((link: { path: unknown }) => link.path === source.gitlink), module = modules.find((module: { path: unknown }) => module.path === source.gitlink);
    if (!link || link.commit !== source.candidate.commit || module?.url !== `https://github.com/${source.repository}.git`) {
      throw new Error('Native related source differs from its declared Gitlink: ' + source.id);
    }
    await gitSourceMaterials(root, directory, entries, source);
  }
  const run: typeof import('./source-materials/recipes/canvas/run-34340650671.json') = await readReceipt(canvas.runReceipt), jobs: typeof import('./source-materials/recipes/canvas/jobs-34340650671.json') = await readReceipt(canvas.jobsReceipt);
  if (run.id !== canvas.runId || run.run_attempt !== canvas.runAttempt || run.repository.full_name !== canvas.repository
    || run.head_sha !== canvas.candidate.commit || run.head_commit.tree_id !== canvas.candidate.tree
    || run.status !== 'completed' || run.conclusion !== 'success') throw new Error('Native npm publication run identity changed.');
  for (const observed of canvas.observedJobs) {
    const job = jobs.jobs.find((job: { id: unknown }) => job.id === observed.jobId);
    if (!job || job.name !== observed.name || job.run_id !== canvas.runId || job.head_sha !== canvas.candidate.commit
      || job.status !== 'completed' || job.conclusion !== 'success') throw new Error('Native npm publication job identity changed: ' + observed.jobId);
  }
  const canvasOwner = canvas.distributions.find(source => source.name === '@napi-rs/canvas');
  if (!canvasOwner) throw new Error('Canvas source is missing its owning npm package.');
  const owner = await registry(canvasOwner);
  if (owner.metadata.gitHead !== canvas.candidate.commit) throw new Error('Native npm registry Git source identity changed.');
  for (const source of canvas.distributions) {
    const { metadata, locked } = await registry(source), response: typeof import('./source-materials/recipes/canvas/attestations-main.json') = await readReceipt(source.attestations);
    const attestation = response.attestations.find((value: { predicateType: string }) => value.predicateType === 'https://slsa.dev/provenance/v1');
    const envelope = attestation?.bundle.dsseEnvelope;
    const statement = envelope && JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8'));
    const definition = statement?.predicate?.buildDefinition, workflow = definition?.externalParameters?.workflow;
    const subject = `pkg:npm/${source.name.replace('@', '%40')}@${source.version}`;
    const digest = locked.integrity?.startsWith('sha512-') ? Buffer.from(locked.integrity.slice(7), 'base64').toString('hex') : null;
    if (!attestation || !metadata.dist.attestations || source.attestations.url !== metadata.dist.attestations.url || envelope?.payloadType !== 'application/vnd.in-toto+json'
      || statement?._type !== 'https://in-toto.io/Statement/v1' || statement.predicateType !== attestation.predicateType
      || !statement.subject.some((value: { name: string; digest: { sha512: unknown } }) => value.name === subject && value.digest.sha512 === digest)
      || workflow.repository !== `https://github.com/${canvas.repository}` || workflow.ref !== 'refs/heads/main'
      || !files.has(workflow.path) || !definition.resolvedDependencies.some((value: { uri: string; digest: { gitCommit: unknown } }) => value.uri === `git+https://github.com/${canvas.repository}@refs/heads/main`
        && value.digest.gitCommit === canvas.candidate.commit)
      || statement.predicate.runDetails.metadata.invocationId !== `https://github.com/${canvas.repository}/actions/runs/${canvas.runId}/attempts/${canvas.runAttempt}`
      || source.name !== owner.metadata.name && owner.metadata.optionalDependencies?.[source.name] !== source.version) {
      throw new Error('Native npm provenance subject or source association changed: ' + source.name);
    }
  }
  await cargoSourceMaterials(root, directory, entries, canvas.cargo, files);
  return catalog;
}

async function producerLog(root: string, directory: string, entries: FileIndex, source: ProducerLog) {
  for (const pin of [source.runReceipt, source.jobReceipt, source.archive]) {
    requirePinnedMember(entries, path.posix.join(directory, pin.path), pin);
  }
  const run: typeof import('./source-materials/run-32952942913.json') = await json(path.join(root, directory, source.runReceipt.path));
  const job: typeof import('./source-materials/job-98128387524.json') = await json(path.join(root, directory, source.jobReceipt.path));
  if (run.id !== source.runId || run.repository.full_name !== source.repository || run.head_sha !== source.candidate.commit
    || run.head_commit.tree_id !== source.candidate.tree || run.status !== 'completed' || run.conclusion !== 'success'
    || job.id !== source.jobId || job.run_id !== source.runId || job.head_sha !== source.candidate.commit
    || job.status !== 'completed' || job.conclusion !== 'success') throw new Error('Build log source identity changed: ' + source.archive.path);
  const raw = gunzipSync(await readFile(path.join(root, directory, source.archive.path)), { maxOutputLength: source.rawLog.bytes + 1 });
  if (raw.length !== source.rawLog.bytes || createHash('sha256').update(raw).digest('hex') !== source.rawLog.sha256) {
    throw new Error('Build log raw bytes changed: ' + source.archive.path);
  }
  return raw.toString('utf8');
}

export async function verifyCurrentSharpReverseCoverage(
  root: string,
  directory: string,
  offer: SharpRelease,
  historicalPlatforms: NativePackages['sharpNativeNotices']['platforms'],
) {
  const historicalByTarget = new Map<string, Record<string, string>>();
  for (const source of historicalPlatforms) {
    const target = source.platform + '-' + source.architecture;
    historicalByTarget.set(target, await json(path.join(root, directory, source.versions.path)));
  }
  const archivesByName = new Map<string, string>();
  for (const archive of offer.archives) {
    if (archivesByName.has(archive.name)) throw new Error('Duplicate Sharp component source archive: ' + archive.name);
    archivesByName.set(archive.name, archive.version);
  }
  for (const platform of offer.platforms) {
    const target = platform.platform + '-' + platform.arch;
    const historical = historicalByTarget.get(target);
    if (!historical) throw new Error('Missing historical Sharp version receipt for target: ' + target);
    for (const [name, version] of Object.entries(platform.versions)) {
      if (historical[name] !== version) {
        if (archivesByName.get(name) !== version) {
          throw new Error(`Missing or mismatched changed Sharp component source for ${target}: ${name}@${version}`);
        }
      } else if (archivesByName.has(name) && archivesByName.get(name) !== version) {
        throw new Error(`Sharp component source version mismatch for ${target}: ${name}@${version}`);
      }
    }
  }
  const requiredCrates = new Map<string, string>();
  for (const lockPin of offer.cargo.locks) {
    const text = await readFile(path.join(root, directory, lockPin.path), 'utf8');
    const blocks = text.split(/^\[\[package\]\]\r?$/mu).slice(1);
    for (const block of blocks) {
      if (cargoString(block, 'source') !== 'registry+https://github.com/rust-lang/crates.io-index') continue;
      const name = cargoString(block, 'name');
      const version = cargoString(block, 'version');
      const checksum = cargoString(block, 'checksum');
      if (!name || !version || !checksum) throw new Error('Malformed Cargo.lock registry package entry in ' + lockPin.path);
      const key = `${name}@${version}`;
      const existing = requiredCrates.get(key);
      if (existing !== undefined && existing !== checksum) {
        throw new Error(`Conflicting Cargo.lock checksum across Sharp locks for crate: ${key}`);
      }
      requiredCrates.set(key, checksum);
    }
  }
  const providedCrates = new Map<string, string>();
  for (const archive of offer.cargo.archives) {
    const key = `${archive.name}@${archive.version}`;
    if (providedCrates.has(key)) throw new Error('Duplicate Sharp Cargo crate archive: ' + key);
    providedCrates.set(key, archive.sha256);
  }
  for (const [key, checksum] of requiredCrates) {
    const actual = providedCrates.get(key);
    if (actual === undefined) throw new Error('Missing Sharp Cargo crate source archive: ' + key);
    if (actual !== checksum) throw new Error('Sharp Cargo crate source checksum mismatch: ' + key);
  }
  for (const key of providedCrates.keys()) {
    if (!requiredCrates.has(key)) throw new Error('Unreferenced Sharp Cargo crate source archive: ' + key);
  }
}

async function currentSharpSourceMaterials(root: string, directory: string, entries: FileIndex, pin: MaterialPin, lock: PackageLock,
  historicalPlatforms: NativePackages['sharpNativeNotices']['platforms']) {
  const relative = path.posix.join(directory, pin.path);
  requirePinnedMember(entries, relative, pin);
  const offer: SharpRelease = await json(path.join(root, relative));
  const bind = (distribution: SharpRelease['sharp']) => {
    const locked = lock.packages[distribution.lockPath];
    if (distribution.lockPath !== 'node_modules/' + distribution.name || !locked || locked.link || locked.version !== distribution.version
      || locked.resolved !== distribution.url || locked.integrity !== distribution.integrity) {
      throw new Error('Sharp source offer differs from the locked distribution: ' + distribution.name);
    }
    return locked;
  };
  const requireSource = (file: MaterialPin) => requirePinnedMember(entries, path.posix.join(directory, file.path), file);
  const sharp = bind(offer.sharp);
  for (const file of [...offer.archives, ...offer.recipes, ...offer.cargo.locks, ...offer.cargo.archives]) requireSource(file);
  const targets = new Set(['linux-x64', 'darwin-arm64', 'win32-x64']);
  for (const platform of offer.platforms) {
    const { arch, component, versions, binding } = platform;
    if (!targets.delete(platform.platform + '-' + arch) || !binding.name.startsWith('@img/sharp-')
      || sharp.optionalDependencies?.[binding.name] !== binding.version) {
      throw new Error('Invalid Sharp source platform binding: ' + binding.name);
    }
    const binary = bind(binding), library = bind(component);
    if (!binary.os?.includes(platform.platform) || !binary.cpu?.includes(arch) || !library.os?.includes(platform.platform)
      || !library.cpu?.includes(arch) || binding.name !== component.name && sharp.optionalDependencies?.[component.name] !== component.version) {
      throw new Error('Sharp source architecture differs from the locked packages: ' + binding.name);
    }
    requireSource(platform.receipt);
    const descriptor: Omit<SharpRelease['sharp'], 'lockPath'> & { versions: typeof versions } =
      await json(path.join(root, directory, platform.receipt.path));
    const { lockPath, ...expected } = component;
    if (!isDeepStrictEqual(descriptor, { ...expected, versions })) {
      throw new Error('Sharp component version receipt differs from the selected package: ' + component.name);
    }
    for (const source of offer.archives) {
      if (Reflect.get(versions, source.name) !== source.version) throw new Error('Missing matching Sharp component source: ' + source.name);
    }
    if (platform.platform === process.platform && arch === process.arch) {
      const installed: { name: string; version: string } = await json(path.join(root, lockPath, 'package.json'));
      const actual = await json(path.join(root, lockPath, 'versions.json'));
      if (installed.name !== component.name || installed.version !== component.version || !isDeepStrictEqual(versions, actual)) {
        throw new Error('Installed Sharp constituent versions differ from the source offer: ' + component.name);
      }
    }
  }
  if (targets.size) throw new Error('Missing Sharp release targets: ' + [...targets].join(', '));
  await verifyCurrentSharpReverseCoverage(root, directory, offer, historicalPlatforms);
  for (const source of offer.upstreamBuilds) {
    if (source.candidate.commit !== offer.libvipsCommit) throw new Error('Sharp producer source commit differs from the build recipe.');
    await producerLog(root, directory, entries, source);
  }
  return relative;
}

export async function buildLogMaterials(root: string, files: Awaited<ReturnType<typeof tree>>) {
  const filename = 'tools/release/source-materials/source-offer.json';
  const directory = path.posix.dirname(filename), entries = new Map(files.map((file) => [file.path, file] as const));
  requirePinnedMember(entries, filename);
  const offer: BuildOffer = await json(path.join(root, filename));
  const logs: BuildLogs = new Map();
  for (const source of offer.sources) {
    logs.set(source.jobId, { source, text: await producerLog(root, directory, entries, source) });
  }
  const recipes = await recipeFragmentMaterials(root, directory, entries, offer.recipeFragments, logs);
  const lock: PackageLock = await json(path.join(root, 'package-lock.json'));
  const historicalSharp = lock.packages['node_modules/sharp']?.version === '0.35.4';
  const packages = await nativePackageMaterials(root, directory, entries, offer.nativePackages, recipes, lock, historicalSharp);
  const sharpRelease = historicalSharp
    ? null
    : await currentSharpSourceMaterials(root, directory, entries, offer.sharpRelease, lock, packages.sharpNativeNotices.platforms);
  return { path: filename, sharpRelease, limitations: [...offer.limitations, ...recipes.limitations, ...packages.limitations] };
}

export async function sourceMaterials(root: string, files: FileEntry[]) {
  const entries = new Map(files.map((file) => [file.path, file] as const));
  const offers = [
    'src/images/system-fonts/harfbuzz/source-offer.json',
    'src/images/jpeg-codec/source-offer.json',
    'src/images/jpeg-codec/runtime-source-offer.json',
    'tests/storage/fixtures/archive-codec-current/source-offer.json',
    'tests/fixtures/recorded-native/jellyfin-source-package.json',
    'tests/fixtures/jellyfin-reference/jellyfin-source-package.json',
  ];
  const requireFile = (relative: string, pin?: {}) => requirePinnedMember(entries, relative, pin);
  const limitations = [];
  for (const filename of offers) {
    requireFile(filename);
    const offer: ProjectOffer = await json(path.join(root, filename)), directory = path.posix.dirname(filename);
    const pins = filename.endsWith('jellyfin-source-package.json')
      ? [offer.archive, offer.sourceManifest, offer.localModifications, offer.license]
      : filename.endsWith('runtime-source-offer.json') ? [offer.runtimeSourceArchive, offer.buildReceipt,
        offer.buildSourceOffer, ...offer.runtime!, ...offer.licenses!]
        : [...(offer.archives ?? []), ...(offer.licenses ?? []), ...(offer.patch ? [offer.patch.after] : []),
          ...(offer.buildRecord ? [offer.buildRecord] : [])];
    for (const pin of pins) {
      const member = pin?.path ?? (pin && 'filename' in pin ? pin.filename : undefined);
      if (!member) throw new Error('Missing source offer member: ' + filename);
      requireFile(path.posix.join(directory, member), pin);
    }
    if (offer.buildRecord) {
      const build: { runtime: MaterialPin[] } = await json(path.join(root, directory, offer.buildRecord.path));
      for (const pin of build.runtime) requireFile(path.posix.join(directory, pin.path), pin);
    }
    if (offer.limitations) limitations.push({ path: filename, limitations: offer.limitations });
  }
  for (const filename of ['LICENSE', 'tests/http/fixtures/mime-types-current/source-offer/mimetypes.2.5.2.nupkg',
    'tests/metadata/fixtures/photo-current/taglib-source/COPYING',
    'src/storage/resources/archive-codec-notice.txt', 'src/storage/resources/archive-codec-licenses.txt']) requireFile(filename);
  limitations.push({ path: 'tests/storage/fixtures/archive-codec-current/source-offer.json',
    limitations: ['Its Emscripten source acquisition does not establish the unknown original toolchain commit or replay the historical binary.'] });
  limitations.push({ path: 'dependency-cache', limitations: [
    'The locked published npm distributions are supplied. Separate upstream source offers remain at their tracked candidate paths; this packager does not acquire missing upstream source archives.',
  ] });
  const licenseCatalogPath = 'tools/release/license-materials/index.json';
  requireFile(licenseCatalogPath);
  const licenseCatalog: typeof import('./license-materials/index.json') = await json(path.join(root, licenseCatalogPath));
  for (const document of licenseCatalog.documents) requireFile(path.posix.join(path.posix.dirname(licenseCatalogPath), document.path), document);
  offers.push(licenseCatalogPath);
  limitations.push({ path: licenseCatalogPath, limitations: licenseCatalog.limitations });
  const { nativeFullSourceMaterials } = await import('./native-full-sources.ts');
  const fullSources = await nativeFullSourceMaterials(root, files), buildLogs = fullSources.buildLogs;
  offers.push(buildLogs.path);
  if (buildLogs.sharpRelease) offers.push(buildLogs.sharpRelease);
  limitations.push({ path: buildLogs.path, limitations: buildLogs.limitations });
  offers.push(fullSources.path);
  limitations.push({ path: fullSources.path, limitations: fullSources.limitations });
  const { rsvgCargoSourceMaterials } = await import('./rsvg-cargo-sources.ts');
  const rsvgCargo = await rsvgCargoSourceMaterials(root, files);
  offers.push(rsvgCargo.path);
  limitations.push(rsvgCargo);
  const { skiaSourceMaterials } = await import('./skia-sources.ts');
  const skia = await skiaSourceMaterials(root, files);
  offers.push(skia.path);
  limitations.push(skia);
  const { skiaDependencySourceMaterials } = await import('./skia-dependency-sources.ts');
  const skiaDependencies = await skiaDependencySourceMaterials(root, files);
  offers.push(skiaDependencies.path);
  limitations.push(skiaDependencies);
  const { canvasCargoSourceMaterials } = await import('./canvas-cargo-sources.ts');
  const canvasCargo = await canvasCargoSourceMaterials(root, files);
  offers.push(canvasCargo.path);
  limitations.push(canvasCargo);
  const { rsvgWindowsSourceMaterials } = await import('./rsvg-windows-sources.ts');
  const rsvgWindows = await rsvgWindowsSourceMaterials(root, files);
  offers.push(rsvgWindows.path);
  limitations.push(rsvgWindows);
  const { rsvgOriginalNoticeMaterials } = await import('./rsvg-original-notices.ts');
  const rsvgOriginalNotices = await rsvgOriginalNoticeMaterials(root, files);
  offers.push(rsvgOriginalNotices.path);
  limitations.push(rsvgOriginalNotices);
  const { canvasCurrentGraphMaterials } = await import('./canvas-current-graphs.ts');
  const canvasCurrentGraphs = await canvasCurrentGraphMaterials(root, files);
  offers.push(canvasCurrentGraphs.path);
  limitations.push(canvasCurrentGraphs);
  const { nativeAggregateSourceMaterials } = await import('./native-aggregate-sources.ts');
  const nativeAggregate = await nativeAggregateSourceMaterials(root, files);
  offers.push(nativeAggregate.path);
  limitations.push(nativeAggregate);
  const { rsvgPosixSourceMaterials } = await import('./rsvg-posix-sources.ts');
  const rsvgPosix = await rsvgPosixSourceMaterials(root, files);
  offers.push(rsvgPosix.path);
  limitations.push(rsvgPosix);
  const { windowsNativeAggregateSourceMaterials } = await import('./windows-native-aggregate-sources.ts');
  const windowsNative = await windowsNativeAggregateSourceMaterials(root, files);
  offers.push(windowsNative.path);
  limitations.push(windowsNative);
  return { offers, limitations };
}
