import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { failureProperty } from '../core/operation-failure.js';
import requestCultures from '../core/resources/request-cultures.json' with { type: 'json' };

interface StoredPluginDeclaration extends Readonly<Record<string, unknown>> {
  id: string;
}

export interface PluginDeclaration extends StoredPluginDeclaration {
  name: string;
  entry: string;
  defaultEnabled?: boolean;
}

export interface StoredPluginManifest extends Readonly<Record<string, unknown>> {
  mediamanager: StoredPluginDeclaration;
}

export interface PluginPackageManifest extends StoredPluginManifest {
  name: string;
  type: 'module';
  version: unknown;
  mediamanager: PluginDeclaration;
}

interface PackageFile {
  readonly name: string;
  readonly bytes: Buffer;
}

export interface InspectedPluginPackage {
  manifest: PluginPackageManifest;
  files: readonly PackageFile[];
  digest: string;
  hasImage: boolean;
}

export interface StoredPluginPackageDescriptor extends Readonly<Record<string, unknown>> {
  manifest: StoredPluginManifest;
}

export interface PluginPackageDescriptor extends StoredPluginPackageDescriptor {
  release: string;
  digestVersion?: number;
  digest: string;
  manifest: PluginPackageManifest;
  hasImage: boolean;
}

export const officialPackagesPath = fileURLToPath(new URL('../../plugins/', import.meta.url));
const sdkPath = fileURLToPath(new URL('../../packages/plugin-sdk/', import.meta.url));
export const validPluginId = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value)
  && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(value);
const imageContentTypes: Readonly<Record<string, string | undefined>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif',
};
export function imageType(filename: unknown) {
  if (typeof filename !== 'string') return undefined;
  return imageContentTypes[path.extname(filename).toLowerCase()];
}

export async function physicalDirectory(directory: string, { missing = false } = {}) {
  const resolved = path.resolve(directory);
  const root = path.parse(resolved).root;
  let cursor = resolved;
  for (;;) {
    try { const stat = await fs.lstat(cursor === root && /^\\\\\?\\[A-Za-z]:\\$/u.test(cursor) ? cursor.slice(4) : cursor);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new TypeError('Plugin directories must be physical directories.');
    } catch (error) { if (!missing || failureProperty(error, 'code') !== 'ENOENT') throw error; }
    const parent = path.dirname(cursor); if (parent === cursor || cursor === root) break; cursor = parent;
  }
  return resolved;
}

const digestVersion = 2;
function hashFiles(files: readonly PackageFile[]) {
  const hash = createHash('sha256');
  for (const file of files) hash.update(file.name).update('\0').update(file.bytes).update('\0');
  return hash.digest('hex');
}

export async function inspectPackage(directory: string, { installed = false } = {}) {
  directory = await physicalDirectory(directory);
  const files: PackageFile[] = []; let size = 0;
  const visit = async (relative = '') => {
    if (relative.split(path.sep).length > 32) throw new TypeError('Plugin package directory depth exceeds its limit.');
    for (const entry of await fs.readdir(path.join(directory, relative), { withFileTypes: true })) {
      if (entry.name === 'node_modules' && !installed) continue;
      if (entry.name.toLowerCase() === 'node_modules') throw new TypeError('Plugin packages cannot contain dependency shadow directories.');
      if (entry.name.startsWith('.') || /[:\\]/.test(entry.name) || entry.isSymbolicLink()) throw new TypeError('Plugin packages cannot contain hidden files, links or alternate streams.');
      const name = path.join(relative, entry.name);
      if (entry.isDirectory()) await visit(name);
      else if (entry.isFile()) {
        const info = await fs.lstat(path.join(directory,name));
        if (files.length >= 4096 || size + info.size > 32 * 1024 * 1024) throw new TypeError('Plugin package exceeds its file or byte limit.');
        const bytes = await fs.readFile(path.join(directory, name)); size += bytes.length;
        if (size > 32 * 1024 * 1024) throw new TypeError('Plugin package changed while being read.');
        files.push({ name: name.replaceAll('\\','/'), bytes });
      } else throw new TypeError('Plugin packages must contain ordinary files.');
    }
  };
  await visit();
  return inspectPackageFiles(files);
}

function validateManifest(manifest: Readonly<Record<string, unknown>>, files: readonly PackageFile[]): asserts manifest is PluginPackageManifest {
  const declaration: Readonly<Record<string, unknown>> = Object(manifest.mediamanager);
  if (!validPluginId(declaration.id) || typeof declaration.name !== 'string' || !declaration.name
    || manifest.type !== 'module' || typeof manifest.name !== 'string'
    || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(String(manifest.version))
    || typeof declaration.entry !== 'string' || !/^[a-zA-Z0-9_./-]+\.js$/.test(declaration.entry)
    || declaration.entry.split('/').includes('..') || declaration.entry.startsWith('/')
    || !files.some(file=>file.name===declaration.entry)) throw new TypeError('Invalid Node plugin manifest.');
  if (declaration.defaultEnabled !== undefined && typeof declaration.defaultEnabled !== 'boolean') throw new TypeError('defaultEnabled must be a boolean.');
  if (manifest.scripts || Object.keys(manifest.dependencies ?? {}).some(name=>!['@mediamanager/plugin-sdk','fast-xml-parser'].includes(name))) {
    throw new TypeError('Plugin dependencies must be bundled; install scripts are not supported.');
  }
}

export function inspectPackageFiles(files: readonly PackageFile[]): InspectedPluginPackage {
  const manifestFile = files.find(file=>file.name==='package.json');
  if (!manifestFile) throw new TypeError('Plugin package.json is required.');
  const parsed: unknown = JSON.parse(manifestFile.bytes.toString('utf8'));
  if (parsed === null) throw new TypeError("Cannot read properties of null (reading 'mediamanager')");
  const manifest: Readonly<Record<string, unknown>> = Object(parsed);
  validateManifest(manifest, files);
  const declaration = manifest.mediamanager;
  const ordered = files.toSorted((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const hasImage = Boolean(imageType(declaration.imagePath) && files.some(file => file.name === declaration.imagePath));
  return { manifest, files, digest: hashFiles(ordered), hasImage };
}

export async function stagePackage(source: string, root: string) {
  return stageInspectedPackage(await inspectPackage(source), root);
}

export async function stageInspectedPackage(inspected: InspectedPluginPackage, root: string): Promise<PluginPackageDescriptor> {
  const release = randomUUID();
  const directory = path.join(root, 'packages', release);
  await physicalDirectory(directory, { missing: true });
  await fs.mkdir(directory, {recursive:true});
  try {
    for (const file of inspected.files) { const target=path.join(directory,file.name); await fs.mkdir(path.dirname(target),{recursive:true}); await fs.writeFile(target,file.bytes,{flag:'wx'}); }
    await prepareDependencies(root, inspected.manifest);
    return { release, digestVersion, digest:inspected.digest, manifest:inspected.manifest, hasImage:inspected.hasImage };
  } catch(error) { await fs.rm(directory,{recursive:true,force:true}); throw error; }
}

// One ordinary-file dependency tree belongs to the host, outside release GC.
// Node resolves it through the release's ancestors; no closer tree may shadow it.
// Instance capture includes these files. Every admission still verifies fresh
// bytes and repairs only a missing facade or one differing from this host SDK.
async function prepareDependencies(hostRoot: string, manifest: PluginPackageManifest) {
  const packages=await physicalDirectory(path.join(hostRoot,'packages'));
  if((await fs.readdir(packages)).some(name=>name.toLowerCase()==='node_modules')) {
    throw new TypeError('Plugin package storage cannot contain dependency shadow directories.');
  }
  const write = async (relative: string, content: string) => {
    const target=path.join(hostRoot,'node_modules',relative),bytes=Buffer.from(content);
    await physicalDirectory(path.dirname(target),{missing:true});await fs.mkdir(path.dirname(target),{recursive:true});
    try {
      if (!(await fs.lstat(target)).isFile()) throw new TypeError('Generated plugin dependencies must be ordinary files.');
      if ((await fs.readFile(target)).equals(bytes)) return;
    }
    catch (error) { if(failureProperty(error, 'code')!=='ENOENT')throw error; }
    await fs.writeFile(target,bytes);
  };
  const parsed: unknown=JSON.parse(await fs.readFile(path.join(sdkPath,'package.json'),'utf8'));
  if (parsed === null) throw new TypeError("Cannot read properties of null (reading 'name')");
  const sdk: Readonly<Record<string, unknown>>=Object(parsed);
  await write('@mediamanager/plugin-sdk/package.json',JSON.stringify({name:sdk.name,type:'module',exports:sdk.exports}));
  if (sdk.exports == null) throw new TypeError('Cannot convert undefined or null to object');
  const exports: Readonly<Record<string, unknown>>=Object(sdk.exports);
  for(const entry of Object.values(exports)) {
    if (typeof entry !== 'string') throw new TypeError('Invalid plugin SDK export path.');
    await write('@mediamanager/plugin-sdk/'+entry,
      'export * from '+JSON.stringify(pathToFileURL(path.join(sdkPath,entry)).href)+';\n');
  }
  const dependencies: Readonly<Record<string, unknown>>=Object(manifest.dependencies);
  if(dependencies['fast-xml-parser']){
    await write('fast-xml-parser/package.json',JSON.stringify({name:'fast-xml-parser',type:'module',exports:'./index.js'}));
    await write('fast-xml-parser/index.js','export * from '+JSON.stringify(import.meta.resolve('fast-xml-parser'))+';\n');
  }
}

// Unversioned releases hashed a depth-first walk with the process's default
// collation. Only an exact match to the stored digest can authorize migration.
function matchesLegacyDigest(files: readonly PackageFile[], expected: unknown) {
  if (!/^[0-9a-f]{64}$/u.test(String(expected))) return false;
  const entries = files.map((file, index) => ({ file, index, parts: file.name.split('/') }));
  const tried = new Set();
  for (const locale of [undefined, 'en-US', ...Intl.Collator.supportedLocalesOf(requestCultures)]) {
    const { compare } = new Intl.Collator(locale);
    const order = entries.toSorted((a, b) => {
      for (let i = 0; i < Math.min(a.parts.length, b.parts.length); i++) {
        if (a.parts[i] !== b.parts[i]) return compare(a.parts[i], b.parts[i]);
      }
      return a.parts.length - b.parts.length;
    });
    const key = order.map(entry => entry.index).join(',');
    if (tried.has(key)) continue;
    tried.add(key);
    if (hashFiles(order.map(entry => entry.file)) === expected) return true;
  }
  return false;
}

async function checkedRelease(root: string, descriptor: StoredPluginPackageDescriptor) {
  const release = descriptor?.release;
  if (typeof release !== 'string' || !/^[0-9a-f-]{36}$/.test(release)) throw new TypeError('Invalid plugin release identity.');
  const directory=path.join(root,'packages',release), inspected=await inspectPackage(directory,{installed:true});
  if (descriptor.digestVersion !== undefined && descriptor.digestVersion !== digestVersion) throw new TypeError('Unknown plugin digest version.');
  if (inspected.digest !== descriptor.digest && (descriptor.digestVersion !== undefined || !matchesLegacyDigest(inspected.files, descriptor.digest))) {
    throw new Error('Installed plugin package integrity check failed.');
  }
  if(JSON.stringify(inspected.manifest)!==JSON.stringify(descriptor.manifest))throw new Error('Installed plugin manifest does not match its persisted descriptor.');
  return { directory, inspected };
}

export async function upgradePackageDigest(root: string, descriptor: StoredPluginPackageDescriptor): Promise<StoredPluginPackageDescriptor> {
  const { inspected } = await checkedRelease(root, descriptor);
  return { ...descriptor, digestVersion, digest: inspected.digest, hasImage: inspected.hasImage };
}

export async function stageInstalledPackage(sourceRoot: string, descriptor: StoredPluginPackageDescriptor, destinationRoot: string) {
  const { inspected } = await checkedRelease(sourceRoot, descriptor);
  return stageInspectedPackage(inspected, destinationRoot);
}

export async function verifyRelease(root: string, descriptor: StoredPluginPackageDescriptor) {
  const { directory, inspected } = await checkedRelease(root, descriptor);
  await prepareDependencies(root,inspected.manifest);
  return directory;
}

export async function installedImage(root: string, descriptor: StoredPluginPackageDescriptor, filename: unknown) {
  const { inspected } = await checkedRelease(root, descriptor);
  return inspected.files.find(file => file.name === filename)?.bytes;
}
