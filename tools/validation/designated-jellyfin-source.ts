import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type PackageDocument from '../../tests/fixtures/jellyfin-reference/jellyfin-source-package.json';
import type ManifestDocument from '../../tests/fixtures/jellyfin-reference/jellyfin-source-manifest.json';
import type ModificationsDocument from '../../tests/fixtures/jellyfin-reference/jellyfin-local-modifications.json';

type SourcePackage = typeof PackageDocument;
type SourceManifest = typeof ManifestDocument;
type Modifications = typeof ModificationsDocument;
type DescriptorName = 'archive' | 'sourceManifest' | 'localModifications' | 'license';
interface Descriptor { path: string; sha256: string; bytes?: number }

export const designatedJellyfinHead = '0a4ae54bbbd88dba2ea784837fb87282cc5f8fe6';
export const designatedJellyfinContentDigest = '730849c1fa1300b114493c8ab3433ffbf28718c6881447a3630ffe89e5340270';
export const designatedJellyfinSourceFiles = 2702;
export const designatedJellyfinDirtyFiles = 24;
export const designatedJellyfinRepository = 'RealJosephus/mediamanager';

const packageFilename = fileURLToPath(new URL('../../tests/fixtures/jellyfin-reference/jellyfin-source-package.json', import.meta.url));
const ordering = 'JavaScript UTF-16 code-unit order; forward-slash paths; LF records';
const descriptorPaths = {
  archive: 'jellyfin-source-0a4ae54bbbd8.zip',
  sourceManifest: 'jellyfin-source-manifest.json',
  localModifications: 'jellyfin-local-modifications.json',
  license: 'LICENSE-Jellyfin.txt',
};
const descriptorPins: Record<DescriptorName, Omit<Descriptor, 'path'>> = {
  archive: { bytes: 4034047, sha256: 'a8d18c608a7e5cd1c6fa429f401aa4f66586e56fa5bfa21cae9addfd301d5444' },
  sourceManifest: { bytes: 530443, sha256: '0a535c2a261093ca23f8cc5105f3bf03bc18c147b3e571b7adc806753ff47692' },
  localModifications: { bytes: 9879, sha256: '034343ea6e38809411184ddbd7659ec7a67c75876c812a871e13fce87419c4e3' },
  license: { sha256: 'f371b80469fb235bc500ec29e0e85b682d4a6157a158567d828ff0be544d4f1d' },
};
const sourceOfferNames: readonly DescriptorName[] = ['archive', 'sourceManifest', 'localModifications', 'license'];
const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function memberPath(value: unknown, label = 'designated Jellyfin source member') {
  if (typeof value !== 'string' || !value || path.isAbsolute(value) || /[:\\\r\n\0]/u.test(value)
    || value.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error(`Invalid ${label} path.`);
  }
  return value;
}

function packageDescriptor(sourcePackage: SourcePackage, name: DescriptorName): Descriptor {
  const descriptor = sourcePackage?.[name], pinned = descriptorPins[name];
  if (!descriptor || descriptor.required !== true || descriptor.path !== descriptorPaths[name]
    || !digest(descriptor.sha256) || descriptor.sha256 !== pinned.sha256
    || ('bytes' in descriptor ? descriptor.bytes : undefined) !== pinned.bytes) {
    throw new Error(`Invalid designated Jellyfin ${name} descriptor.`);
  }
  memberPath(descriptor.path);
  return descriptor;
}

function validatePackage(sourcePackage: SourcePackage) {
  if (sourcePackage?.schemaVersion !== 1 || sourcePackage.prefix !== 'jellyfin-source/'
    || sourcePackage.head !== designatedJellyfinHead || sourcePackage.patchedGitTree !== 'db27ebf057e75be44533e352f7600c89a1f21fe3'
    || sourcePackage.sourceContentDigest !== designatedJellyfinContentDigest
    || sourcePackage.sourceFiles !== designatedJellyfinSourceFiles
    || sourcePackage.localModificationFiles !== designatedJellyfinDirtyFiles
    || !Number.isSafeInteger(sourcePackage.sourceBytes) || sourcePackage.sourceBytes < 0
    || !Array.isArray(sourcePackage.excludedSourceFiles) || sourcePackage.excludedSourceFiles.length !== 0
    || sourcePackage.audit?.manifestDigestsMatched !== true
    || sourcePackage.audit?.allLocalModificationsRetained !== true
    || sourcePackage.audit?.noInstanceOrBuildOutputInputs !== true
    || sourcePackage.audit?.sourcePathAndCredentialMarkerReview !== true
    || sourcePackage.audit?.archiveMemberDigestsMatched !== true) {
    throw new Error('The designated Jellyfin source package identity or audit declaration changed.');
  }
  for (const name of sourceOfferNames) packageDescriptor(sourcePackage, name);
}

function statusEntries(value: unknown) {
  if (typeof value !== 'string' || !value.endsWith('\0')) throw new Error('Invalid designated Jellyfin Git status capture.');
  const records = value.slice(0, -1).split('\0');
  if (records.some(record => record.length < 4 || record[2] !== ' ')) throw new Error('Invalid designated Jellyfin Git status record.');
  return records.map(record => {
    const status = record.slice(0, 2), sourcePath = memberPath(record.slice(3), 'designated Jellyfin dirty source');
    if (status !== ' M' && status !== '??') throw new Error('Unexpected designated Jellyfin Git status.');
    return { status, path: sourcePath };
  });
}

/** Validate the semantic links between the pinned package, manifest and local-modification ledger. */
export function validateDesignatedJellyfinSourceDocuments({ sourcePackage, manifest, modifications }: {
  sourcePackage: SourcePackage; manifest: SourceManifest; modifications: Modifications;
}) {
  validatePackage(sourcePackage);
  if (manifest?.source !== 'designated-jellyfin-source' || manifest.head !== designatedJellyfinHead
    || manifest.ordering !== ordering || manifest.contentDigest !== designatedJellyfinContentDigest
    || !Array.isArray(manifest.files) || manifest.files.length !== designatedJellyfinSourceFiles) {
    throw new Error('The designated Jellyfin source manifest identity changed.');
  }
  const sourcePaths: string[] = [], sourceByPath = new Map<string, SourceManifest['files'][number]>();
  const aggregate = createHash('sha256');
  let sourceBytes = 0;
  for (const file of manifest.files) {
    const sourcePath = memberPath(file?.path);
    if (!Number.isSafeInteger(file.size) || file.size < 0 || !digest(file.sha256) || sourceByPath.has(sourcePath)) {
      throw new Error('Invalid or duplicate designated Jellyfin source descriptor.');
    }
    sourcePaths.push(sourcePath); sourceByPath.set(sourcePath, file); sourceBytes += file.size;
    aggregate.update(`${sourcePath}\t${file.sha256}\n`);
  }
  if (JSON.stringify(sourcePaths) !== JSON.stringify([...sourcePaths].sort())) {
    throw new Error('The designated Jellyfin source manifest is not in its declared order.');
  }
  if (aggregate.digest('hex') !== designatedJellyfinContentDigest || sourceBytes !== sourcePackage.sourceBytes) {
    throw new Error('The designated Jellyfin aggregate source identity changed.');
  }
  const dirty = statusEntries(manifest.status);
  if (dirty.length !== designatedJellyfinDirtyFiles || new Set(dirty.map(entry => entry.path)).size !== dirty.length
    || dirty.filter(entry => entry.status === ' M').length !== designatedJellyfinDirtyFiles - 1 || dirty.filter(entry => entry.status === '??').length !== 1) {
    throw new Error('The designated Jellyfin dirty-source status is incomplete.');
  }
  if (modifications?.head !== designatedJellyfinHead
    || modifications.sourceContentDigest !== designatedJellyfinContentDigest
    || modifications.original !== manifest.source || modifications.status !== manifest.status
    || typeof modifications.copy !== 'string' || !modifications.copy
    || !Array.isArray(modifications.entries) || modifications.entries.length !== designatedJellyfinDirtyFiles) {
    throw new Error('The designated Jellyfin local-modification ledger identity changed.');
  }
  const dirtyByPath = new Map(dirty.map(entry => [entry.path, entry.status])), modificationPaths = new Set<string>();
  for (const entry of modifications.entries) {
    const sourcePath = memberPath(entry?.path, 'designated Jellyfin local modification');
    const pinned = sourceByPath.get(sourcePath), descriptor = entry.sourceDescriptor;
    if (!pinned || modificationPaths.has(sourcePath) || dirtyByPath.get(sourcePath) !== entry.status || descriptor?.path !== sourcePath
      || descriptor.size !== pinned.size || descriptor.sha256 !== pinned.sha256) {
      throw new Error('A designated Jellyfin local modification is not bound to its source descriptor.');
    }
    modificationPaths.add(sourcePath);
  }
  if (modificationPaths.size !== dirtyByPath.size || [...dirtyByPath.keys()].some(sourcePath => !modificationPaths.has(sourcePath))) {
    throw new Error('The designated Jellyfin dirty-source ledger is not bidirectionally complete.');
  }
  const license = sourceByPath.get('LICENSE');
  if (!license || license.sha256 !== sourcePackage.license.sha256) {
    throw new Error('The designated Jellyfin license is not bound to the source manifest.');
  }
  return { sourceByPath, dirtyByPath, sourceBytes };
}

async function ordinary(root: string, relative: string) {
  memberPath(relative);
  let filename = root;
  for (const part of ['', ...relative.split('/')]) {
    if (part) filename = path.join(filename, part);
    if ((await lstat(filename)).isSymbolicLink()) throw new Error('A designated Jellyfin source input traverses a symbolic link.');
  }
  if (!(await lstat(filename)).isFile()) throw new Error('A designated Jellyfin source input is not an ordinary file.');
  return filename;
}

async function expected(root: string, descriptor: Descriptor) {
  const filename = await ordinary(root, descriptor.path), bytes = await readFile(filename);
  if ((descriptor.bytes != null && bytes.length !== descriptor.bytes) || hash(bytes) !== descriptor.sha256) {
    throw new Error(`Designated Jellyfin source input changed: ${descriptor.path}`);
  }
  return { filename, bytes, descriptor: { path: descriptor.path, bytes: bytes.length, sha256: descriptor.sha256 } };
}

/** Verify the sealed Jellyfin source package and prepare its publishable attachments. */
export async function verifyDesignatedJellyfinSourcePackage(filename = packageFilename) {
  const root = path.dirname(path.resolve(filename));
  const resolvedPackage = await ordinary(root, path.basename(filename)), packageBytes = await readFile(resolvedPackage);
  const sourcePackage: SourcePackage = JSON.parse(packageBytes.toString('utf8'));
  validatePackage(sourcePackage);
  const load = (name: DescriptorName) => expected(root, packageDescriptor(sourcePackage, name));
  const attachments = { archive: await load('archive'), sourceManifest: await load('sourceManifest'),
    localModifications: await load('localModifications'), license: await load('license') };
  const manifest: SourceManifest = JSON.parse(attachments.sourceManifest.bytes.toString('utf8'));
  const modifications: Modifications = JSON.parse(attachments.localModifications.bytes.toString('utf8'));
  const semantic = validateDesignatedJellyfinSourceDocuments({ sourcePackage, manifest, modifications });
  if (attachments.license.descriptor.bytes !== semantic.sourceByPath.get('LICENSE')?.size) {
    throw new Error('The designated Jellyfin license size is not bound to the source manifest.');
  }
  const packageSha256 = hash(packageBytes);
  const inputs = [{ filename: resolvedPackage, bytes: packageBytes.length, sha256: packageSha256 },
    ...Object.values(attachments).map(value => ({ filename: value.filename, bytes: value.descriptor.bytes, sha256: value.descriptor.sha256 }))];
  const source = 'designated-jellyfin-source';
  const publicDocuments = {
    sourceManifest: { ...manifest, source },
    localModifications: { ...modifications, original: source, copy: 'sealed-source-tree' },
  };
  const sourceOfferAttachments = sourceOfferNames.map(name => {
    const attachment = attachments[name];
    if (name === 'license' || name === 'archive') return { bytes: attachment.bytes, descriptor: attachment.descriptor };
    const document = publicDocuments[name];
    const bytes = Buffer.from(JSON.stringify(document, null, 2) + '\n');
    return { bytes, descriptor: { path: attachment.descriptor.path, bytes: bytes.length, sha256: hash(bytes) } };
  });
  const sourceOffer = sourceOfferAttachments.map(({ descriptor }) => descriptor);
  return { package: sourcePackage, manifest, modifications, attachments, inputs, sourceOffer, sourceOfferAttachments,
    packageFilename: resolvedPackage, packageSha256 };
}
