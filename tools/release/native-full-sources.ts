import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { buildLogMaterials, json, removeOwned } from './materials.ts';
import { nativeFallbackSourceMaterials } from './native-fallback-sources.ts';

function command(args: string[], cwd: string) {
  const child = spawn('tar', args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let error: Error, stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-1024 * 1024); });
  child.on('error', (value) => { error = value; });
  const settled = new Promise<{ code: unknown; signal: unknown }>(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  return { child, async finish() {
    const { code, signal } = await settled;
    if (error) throw error;
    if (code !== 0 || signal) throw new Error(`Source archive reader failed (${signal ?? code}): ${stderr}`);
  }, settled };
}

async function archiveMembers(filename: string, members: Array<{ path: string; kind: string; sha256?: string; bytes: number }>, work: string) {
  // A relative archive name also avoids GNU tar interpreting a Windows drive as a remote host.
  const archive = path.relative(work, filename).split(path.sep).join('/');
  const listing = command(['-tf', archive], work);
  listing.child.stdout.setEncoding('utf8');
  let output = '', outputBytes = 0;
  try {
    for await (const chunk of listing.child.stdout) {
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes > 16 * 1024 * 1024) throw new Error('Source member listing exceeds its complete-output bound.');
      output += chunk;
    }
    await listing.finish();
  } catch (error) { listing.child.kill(); await listing.settled; throw error; }
  const canonical = (name: string) => name.endsWith('/') ? name.slice(0, -1) : name;
  const expected = new Map(members.map((member) => [canonical(member.path), member] as const));
  const names = output.split(/\r?\n/u).filter(Boolean).map(canonical);
  if (expected.size !== members.length || names.length !== members.length || new Set(names).size !== names.length
   ) throw new Error('Original source archive membership changed.');
  // Select regular files explicitly. Original directories and links remain in the supplied archive;
  // their platform-specific extraction-to-stdout behavior cannot alter the regular-file boundaries.
  const files = names.map(name => {
    const member = expected.get(name);
    if (!member) throw new Error('Original source archive contains an unexpected member: ' + name);
    return member;
  }).filter(member => member.kind === 'file');
  if (files.some((file) => file.path.includes('\n') || file.path.includes('\r'))) throw new Error('Source file selector contains a line break.');
  const selector = path.join(work, 'regular-members.txt');
  await writeFile(selector, files.map((file) => file.path).join('\n') + '\n', { flag: 'wx' });
  const extraction = command(['-xOf', archive, '-T', path.basename(selector)], work);
  let index = 0, bytes = 0, hash = createHash('sha256');
  const finishFile = () => {
    if (hash.digest('hex') !== files[index]!.sha256) throw new Error('Original source member bytes changed: ' + files[index]!.path);
    index += 1; bytes = 0; hash = createHash('sha256');
  };
  try {
    for await (const chunk of extraction.child.stdout) {
      let offset = 0;
      while (offset < chunk.length) {
        while (index < files.length && bytes === files[index]!.bytes) finishFile();
        if (index === files.length) throw new Error('Source archive emitted unbound file bytes.');
        const length = Math.min(chunk.length - offset, files[index]!.bytes - bytes);
        hash.update(chunk.subarray(offset, offset + length)); bytes += length; offset += length;
      }
    }
    await extraction.finish();
    while (index < files.length && bytes === files[index]!.bytes) finishFile();
    if (index !== files.length) throw new Error('Source archive regular-file stream is incomplete.');
  } catch (error) { extraction.child.kill(); await extraction.settled; throw error; }
}

export async function nativeFullSourceMaterials(root: string, files: Awaited<ReturnType<typeof import('./materials.ts').tree>>) {
  const buildLogs = await buildLogMaterials(root, files);
  const directory = 'tools/release/source-materials', entries = new Map(files.map((file) => [file.path, file] as const));
  const offer = await json(path.join(root, directory, 'source-offer.json'));
  const pinned = (pin: { path: string; bytes: unknown; sha256: unknown }) => {
    const member = entries.get(path.posix.join(directory, pin.path));
    if (!member || member.kind || member.bytes !== pin.bytes || member.sha256 !== pin.sha256) {
      throw new Error('Complete native source material is missing or changed: ' + pin.path);
    }
  };
  pinned(offer.nativeFullSources);
  const catalog: typeof import('./source-materials/native-full-sources.json') = await json(path.join(root, directory, offer.nativeFullSources.path));
  const recipes = await json(path.join(root, directory, offer.recipeFragments.path));
  const recipe = recipes.sources.find((source: { id: unknown }) => source.id === catalog.recipe.sourceId);
  const recipeFile = (name: unknown) => recipe.files.find((file: { upstreamPath: unknown }) => file.upstreamPath === name);
  const versionText = await readFile(path.join(root, directory, recipeFile(catalog.recipe.versionFile).path), 'utf8');
  const build = await readFile(path.join(root, directory, recipeFile(catalog.recipe.buildFile).path), 'utf8');
  const versions = new Map([...versionText.matchAll(/^(VERSION_[A-Z0-9_]+)=([^\r\n]+)\r?$/gmu)].map(match => [match[1], match[2]] as const));
  const version = (name: string) => {
    const value = versions.get(name);
    if (value === undefined) throw new Error('Unbound source recipe version: ' + name);
    return value;
  };
  const expand = (template: string) => template
    .replace(/\$\(without_patch \$(VERSION_[A-Z0-9_]+)\)/gu, (_, name) => version(name).replace(/\.[^.]+$/u, ''))
    .replace(/\$\(without_prerelease \$(VERSION_[A-Z0-9_]+)\)/gu, (_, name) => version(name).split('-')[0])
    .replace(/\$\{(VERSION_[A-Z0-9_]+)\}/gu, (_, name: string) => version(name));
  const native = await json(path.join(root, directory, offer.nativePackages.path));
  for (const platform of native.sharpNativeNotices.platforms) {
    if (platform.platform !== process.platform || platform.architecture !== process.arch) continue;
    const metadata = buildLogs.sharpRelease ? path.join(directory, platform.versions.path) : platform.versions.member;
    const actual = await json(path.join(root, metadata));
    for (const source of catalog.sources) {
      if (actual[source.name] !== source.version) {
        const label = buildLogs.sharpRelease ? 'Recorded' : 'Installed';
        throw new Error(label + ' native source version differs: ' + source.name);
      }
    }
  }
  const checked: Array<{ source: (typeof catalog.sources)[number]; members: Parameters<typeof archiveMembers>[1] }> = [];
  for (const source of catalog.sources) {
    pinned(source.archive); pinned(source.members);
    if (versions.get(source.versionVariable) !== source.version || !build.includes(source.downloadTemplate)
      || expand(source.downloadTemplate) !== source.archive.url || !build.includes(source.modifications.posix.originalRegion)) {
      throw new Error('Complete source differs from its original version recipe: ' + source.name);
    }
    const checksum = source.checksumSource;
    if (checksum.receipt) {
      pinned(checksum.receipt);
      const original = await readFile(path.join(root, directory, checksum.receipt.path), 'utf8');
      if (checksum.url !== source.archive.url + '.sha256sum' || original.trim().split(/\s+/u)[0] !== source.archive.sha256) {
        throw new Error('Complete source differs from its original published checksum: ' + source.name);
      }
    } else {
      const owner = recipes.sources.find((owner: { id: unknown }) => owner.id === checksum.sourceId);
      const file = owner?.files.find((file: { upstreamPath: unknown }) => file.upstreamPath === checksum.upstreamPath);
      if (!file) throw new Error('Complete source checksum recipe is absent: ' + source.name);
      const fields = new Map((await readFile(path.join(root, directory, file.path), 'utf8')).split(/\r?\n/u)
        .filter(line => line.includes(':=')).map(line => {
          const [name, value] = line.split(':=');
          return [name.trim(), value.trim()] as const;
        }));
      if (fields.get(checksum.variablePrefix + '_VERSION') !== source.version
        || fields.get(checksum.variablePrefix + '_CHECKSUM') !== source.archive.sha256) {
        throw new Error('Complete source differs from its original recipe checksum: ' + source.name);
      }
    }
    const members: Parameters<typeof archiveMembers>[1] = await json(path.join(root, directory, source.members.path));
    const byPath = new Map(members.map((member) => [member.path, member] as const));
    for (const notice of source.notices) {
      pinned(notice);
      const member = byPath.get(notice.member);
      if (member?.kind !== 'file' || member.bytes !== notice.bytes || member.sha256 !== notice.sha256) {
        throw new Error('Complete source notice differs from its archive member: ' + notice.member);
      }
    }
    for (const patch of source.modifications.posix.patches) {
      if (!recipes.patches.some((original: { path: unknown; url: unknown }) => original.path === patch.path && original.url === patch.url)) {
        throw new Error('Complete source patch differs from its original recipe: ' + source.name);
      }
    }
    const windows = recipes.sources.find((owner: { id: unknown }) => owner.id === source.modifications.windows.sourceId);
    for (const patch of source.modifications.windows.patches) {
      if (!windows.files.some((original: { path: unknown; upstreamPath: unknown }) => original.path === patch.path && original.upstreamPath === patch.upstreamPath)) {
        throw new Error('Complete Windows source patch differs from its original Git recipe: ' + source.name);
      }
    }
    checked.push({ source, members });
  }
  if (!entries.has(path.posix.join(directory, catalog.instructions))) throw new Error('Complete native source access instructions are missing.');
  await nativeFallbackSourceMaterials(root, files);
  const parent = path.join(root, '.test-output'); await mkdir(parent, { recursive: true });
  const work = await mkdtemp(path.join(parent, 'native-source-reader-'));
  let failed = false, primary;
  try {
    for (const { source, members } of checked) {
      const target = path.join(work, source.name); await mkdir(target);
      await archiveMembers(path.join(root, directory, source.archive.path), members, target);
    }
  } catch (error) { failed = true; primary = error; }
  try { await removeOwned(parent, work); }
  catch (error) {
    if (failed) throw new AggregateError([primary, error], (primary as { message: undefined | string })?.message ?? 'Source reader and cleanup failed.', { cause: primary });
    throw error;
  }
  if (failed) throw primary;
  return { path: path.posix.join(directory, offer.nativeFullSources.path), limitations: catalog.limitations, buildLogs };
}
