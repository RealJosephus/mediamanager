import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { repositoryRoot } from './paths.ts';

type NonFileState =
  | { available: false; kind?: undefined }
  | { available: false; kind: 'unsupported'; errorCode: 'UNSUPPORTED_INPUT_TYPE' }
  | { available: false; kind: 'symbolic-link'; target: string; errorCode: 'UNSUPPORTED_INPUT_LINK' }
  | { available: boolean; kind: 'directory'; entries?: (FileState & { name: string })[]; entriesSha256?: string }
  | { available: true; kind: 'runtime-link'; target: string; resolvedTarget: string; targetKind: 'file' | 'directory'; targetSha256?: string }
  | { available: boolean; kind: 'workspace-link'; target: string; package: FileDescription };
export type FileState =
  | { available: true; kind: 'file'; bytes: number; sha256: string }
  | (NonFileState & { bytes?: never; sha256?: never });
export type FileDescription = FileState & { filename: string };

const sdkRuntimeLink = path.join(repositoryRoot, 'packages/plugin-sdk/node_modules/@mediamanager/server-runtime');

export async function isBundledSdkRuntime(filename: string) {
  return path.relative(filename, sdkRuntimeLink) === ''
    && path.relative(await realpath(filename), path.join(repositoryRoot, 'src')) === '';
}

export function isWithin(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

export async function pathContainsLink(parent: string, target: string) {
  const relative = path.relative(parent, target);
  if (!isWithin(parent, target)) return false;
  let current = parent;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if ((await lstat(current)).isSymbolicLink()) return true;
  }
  return false;
}

export function sha256(bytes: string | Uint8Array) { return createHash('sha256').update(bytes).digest('hex'); }
async function fileSha256(filename: string) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(filename, { highWaterMark: 256 * 1024 })) digest.update(chunk);
  return digest.digest('hex');
}

export async function describeFile(filename: string, { recursive = true, workspaceLinks = false, containedLinks }: {
  recursive?: boolean; workspaceLinks?: boolean; containedLinks?: string;
} = {}): Promise<FileDescription> {
  try {
    const info = await lstat(filename);
    if (info.isSymbolicLink()) {
      if (containedLinks && path.resolve(filename) !== path.resolve(containedLinks)) {
        const target = await realpath(filename), boundary = await realpath(containedLinks);
        const relative = path.relative(boundary, target);
        if (relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
          const targetInfo = await lstat(target);
          if (targetInfo.isFile() || targetInfo.isDirectory()) return {
            filename, available: true, kind: 'runtime-link', target: await readlink(filename),
            resolvedTarget: relative.replaceAll('\\', '/'), targetKind: targetInfo.isFile() ? 'file' : 'directory',
            ...(targetInfo.isFile() ? { targetSha256: sha256(await readFile(target)) } : {})
          };
        }
      }
      if (workspaceLinks) {
        const target = await realpath(filename), relative = path.relative(repositoryRoot, target).replaceAll('\\','/');
        const name = await isBundledSdkRuntime(filename) ? '@mediamanager/server-runtime'
          : path.relative(path.join(repositoryRoot,'node_modules'), filename).replaceAll('\\','/');
        const root = JSON.parse(await readFile(path.join(repositoryRoot,'package.json'),'utf8'));
        const [directory, member, extra] = relative.split('/');
        const declared = root.workspaces?.includes(relative) || member && !extra && root.workspaces?.includes(directory + '/*');
        if (declared && isWithin(repositoryRoot, target) && !await pathContainsLink(repositoryRoot,target)) {
          const manifest = JSON.parse(await readFile(path.join(target,'package.json'),'utf8'));
          if (manifest.name === name) {
            const bound = await describeFile(target, { recursive, workspaceLinks: relative === 'packages/plugin-sdk' });
            return {filename,available:bound.available,kind:'workspace-link',target:await readlink(filename),package:bound};
          }
        }
      }
      return { filename, available: false, kind: 'symbolic-link', target: await readlink(filename), errorCode: 'UNSUPPORTED_INPUT_LINK' };
    }
    if (info.isDirectory() && recursive) {
      const entries = [];
      for (const name of (await readdir(filename)).sort()) {
        const { filename: ignored, ...description } = await describeFile(path.join(filename, name),{workspaceLinks,containedLinks});
        entries.push({ name, ...description });
      }
      return { filename, available: entries.every(entry => entry.available), kind: 'directory', entries,
        entriesSha256: sha256(JSON.stringify(entries)) };
    }
    if (info.isDirectory()) return { filename, available: true, kind: 'directory' };
    if (info.isFile()) return { filename, available: true, kind: 'file', bytes: info.size, sha256: await fileSha256(filename) };
    return { filename, available: false, kind: 'unsupported', errorCode: 'UNSUPPORTED_INPUT_TYPE' };
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return { filename, available: false };
  }
}

export async function describeRegularFile(filename: string) {
  const descriptor = await describeFile(filename);
  if (descriptor.kind !== 'file') throw new Error('Expected an ordinary input file: ' + filename);
  return descriptor;
}
