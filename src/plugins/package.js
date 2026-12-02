import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import requestCultures from '../core/resources/request-cultures.json' with { type: 'json' };

export const officialPackagesPath = fileURLToPath(new URL('../../plugins/', import.meta.url));
const sdkPath = fileURLToPath(new URL('../../packages/plugin-sdk/', import.meta.url));
export const validPluginId = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value)
  && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(value);
export function imageType(filename) {
  if (typeof filename !== 'string') return undefined;
  return { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.webp': 'image/webp', '.avif': 'image/avif' }[path.extname(filename).toLowerCase()];
}

export async function physicalDirectory(directory, { missing = false } = {}) {
  const resolved = path.resolve(directory);
  const root = path.parse(resolved).root;
  let cursor = resolved;
  for (;;) {
    try { const stat = await fs.lstat(cursor === root && /^\\\\\?\\[A-Za-z]:\\$/u.test(cursor) ? cursor.slice(4) : cursor);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new TypeError('Plugin directories must be physical directories.');
    } catch (error) { if (!missing || error.code !== 'ENOENT') throw error; }
    const parent = path.dirname(cursor); if (parent === cursor || cursor === root) break; cursor = parent;
  }
  return resolved;
}

const digestVersion = 2;
function hashFiles(files) {
  const hash = createHash('sha256');
  for (const file of files) hash.update(file.name).update('\0').update(file.bytes).update('\0');
  return hash.digest('hex');
}

export async function inspectPackage(directory, { installed = false } = {}) {
  directory = await physicalDirectory(directory);
  const files = []; let size = 0;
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

export function inspectPackageFiles(files) {
  const manifestFile = files.find(file=>file.name==='package.json');
  if (!manifestFile) throw new TypeError('Plugin package.json is required.');
  const manifest = JSON.parse(manifestFile.bytes.toString('utf8')), declaration = manifest.mediamanager;
  if (!validPluginId(declaration?.id) || typeof declaration.name !== 'string' || !declaration.name
    || manifest.type !== 'module' || typeof manifest.name !== 'string'
    || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(manifest.version)
    || typeof declaration.entry !== 'string' || !/^[a-zA-Z0-9_./-]+\.js$/.test(declaration.entry)
    || declaration.entry.split('/').includes('..') || declaration.entry.startsWith('/')
    || !files.some(file=>file.name===declaration.entry)) throw new TypeError('Invalid Node plugin manifest.');
  if (declaration.defaultEnabled !== undefined && typeof declaration.defaultEnabled !== 'boolean') throw new TypeError('defaultEnabled must be a boolean.');
  if (manifest.scripts || Object.keys(manifest.dependencies ?? {}).some(name=>!['@mediamanager/plugin-sdk','fast-xml-parser'].includes(name))) {
    throw new TypeError('Plugin dependencies must be bundled; install scripts are not supported.');
  }
  const ordered = files.toSorted((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const hasImage = Boolean(imageType(declaration.imagePath) && files.some(file => file.name === declaration.imagePath));
  return { manifest, files, digest: hashFiles(ordered), hasImage };
}

export async function stagePackage(source, root) {
  return stageInspectedPackage(await inspectPackage(source), root);
}

export async function stageInspectedPackage(inspected, root) {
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
async function prepareDependencies(hostRoot, manifest) {
  const packages=await physicalDirectory(path.join(hostRoot,'packages'));
  if((await fs.readdir(packages)).some(name=>name.toLowerCase()==='node_modules')) {
    throw new TypeError('Plugin package storage cannot contain dependency shadow directories.');
  }
  const write = async (relative, content) => {
    const target=path.join(hostRoot,'node_modules',relative),bytes=Buffer.from(content);
    await physicalDirectory(path.dirname(target),{missing:true});await fs.mkdir(path.dirname(target),{recursive:true});
    try {
      if (!(await fs.lstat(target)).isFile()) throw new TypeError('Generated plugin dependencies must be ordinary files.');
      if ((await fs.readFile(target)).equals(bytes)) return;
    }
    catch (error) { if(error.code!=='ENOENT')throw error; }
    await fs.writeFile(target,bytes);
  };
  const sdk=JSON.parse(await fs.readFile(path.join(sdkPath,'package.json'),'utf8'));
  await write('@mediamanager/plugin-sdk/package.json',JSON.stringify({name:sdk.name,type:'module',exports:sdk.exports}));
  for(const entry of Object.values(sdk.exports))await write('@mediamanager/plugin-sdk/'+entry,
    'export * from '+JSON.stringify(pathToFileURL(path.join(sdkPath,entry)).href)+';\n');
  if(manifest.dependencies?.['fast-xml-parser']){
    await write('fast-xml-parser/package.json',JSON.stringify({name:'fast-xml-parser',type:'module',exports:'./index.js'}));
    await write('fast-xml-parser/index.js','export * from '+JSON.stringify(import.meta.resolve('fast-xml-parser'))+';\n');
  }
}

// Unversioned releases hashed a depth-first walk with the process's default
// collation. Only an exact match to the stored digest can authorize migration.
function matchesLegacyDigest(files, expected) {
  if (!/^[0-9a-f]{64}$/u.test(expected)) return false;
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

async function checkedRelease(root, descriptor) {
  if (!/^[0-9a-f-]{36}$/.test(descriptor?.release ?? '')) throw new TypeError('Invalid plugin release identity.');
  const directory=path.join(root,'packages',descriptor.release), inspected=await inspectPackage(directory,{installed:true});
  if (descriptor.digestVersion !== undefined && descriptor.digestVersion !== digestVersion) throw new TypeError('Unknown plugin digest version.');
  if (inspected.digest !== descriptor.digest && (descriptor.digestVersion !== undefined || !matchesLegacyDigest(inspected.files, descriptor.digest))) {
    throw new Error('Installed plugin package integrity check failed.');
  }
  if(JSON.stringify(inspected.manifest)!==JSON.stringify(descriptor.manifest))throw new Error('Installed plugin manifest does not match its persisted descriptor.');
  return { directory, inspected };
}

export async function upgradePackageDigest(root, descriptor) {
  const { inspected } = await checkedRelease(root, descriptor);
  return { ...descriptor, digestVersion, digest: inspected.digest, hasImage: inspected.hasImage };
}

export async function stageInstalledPackage(sourceRoot, descriptor, destinationRoot) {
  const { inspected } = await checkedRelease(sourceRoot, descriptor);
  return stageInspectedPackage(inspected, destinationRoot);
}

export async function verifyRelease(root, descriptor) {
  const { directory } = await checkedRelease(root, descriptor);
  await prepareDependencies(root,descriptor.manifest);
  return directory;
}

export async function installedImage(root, descriptor, filename) {
  const { inspected } = await checkedRelease(root, descriptor);
  return inspected.files.find(file => file.name === filename)?.bytes;
}
