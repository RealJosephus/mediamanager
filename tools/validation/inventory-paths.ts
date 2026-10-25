import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isBundledSdkRuntime, isWithin, pathContainsLink } from './file-inputs.ts';
import { isJsonObject } from './json-object.ts';
import { repositoryRoot } from './paths.ts';
import { isValidationTypeScriptSource } from './test-selection.ts';

export const runtimePrefix = '@mediamanager/server-runtime/';

function errorCode(error: unknown) {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code) return String(error.code);
  return error instanceof Error ? error.name : String(error);
}

export async function filesIn(directory: string, traversal: { root: string; rootRealPath: string } | null = null): Promise<string[]> {
  const resolvedDirectory = path.resolve(directory);
  const directoryInfo = await lstat(resolvedDirectory);
  if (directoryInfo.isSymbolicLink()) {
    throw new Error(`Symbolic links are not supported in validation discovery: ${resolvedDirectory}.`);
  }
  if (!directoryInfo.isDirectory()) {
    throw new Error(`Validation discovery requires a directory: ${resolvedDirectory}.`);
  }
  const directoryRealPath = await realpath(resolvedDirectory);
  const state = traversal || { root: resolvedDirectory, rootRealPath: directoryRealPath };
  if (!isWithin(state.rootRealPath, directoryRealPath)) {
    throw new Error(`Validation discovery escaped its real root: ${resolvedDirectory}.`);
  }
  const files = [];
  for (const entry of await readdir(resolvedDirectory, { withFileTypes: true })) {
    const filename = path.join(resolvedDirectory, entry.name);
    const info = await lstat(filename);
    if (info.isSymbolicLink()) {
      // npm pack links the SDK bundle to src, whose files are already discovered directly.
      if (await isBundledSdkRuntime(filename)) continue;
      throw new Error(`Symbolic links are not supported in validation discovery: ${filename}.`);
    }
    if (info.isDirectory()) files.push(...await filesIn(filename, state));
    else if (info.isFile()) files.push(filename);
    else throw new Error(`Unsupported filesystem entry in validation discovery: ${filename}.`);
  }
  return files.sort();
}

export function caseFoldedEntryMap(paths: Iterable<string>) {
  const result = new Map<string, string>();
  for (const entry of paths) {
    const key = entry.toLocaleLowerCase('en-US');
    const existing = result.get(key);
    if (existing && existing !== entry) {
      throw new Error(`Validation inventory contains a case-fold collision: ${existing} and ${entry}.`);
    }
    result.set(key, entry);
  }
  return result;
}

function specifierBase(importer: string, specifier: string) {
  const withoutQuery = specifier.replace(/[?#].*$/u, '');
  if (withoutQuery.startsWith('file:')) return fileURLToPath(withoutQuery);
  if (path.isAbsolute(withoutQuery) || /^[A-Za-z]:[\\/]/u.test(withoutQuery)) return path.resolve(withoutQuery);
  return fileURLToPath(new URL(withoutQuery.replaceAll('\\', '/'), pathToFileURL(importer)));
}

export async function resolveLocalImport(importer: string, dependency: { kind: string; specifier: string }, {
  repository = repositoryRoot, rootRealPath, knownEntries = new Map<string, string>(),
}: { repository?: string; rootRealPath?: string; knownEntries?: ReadonlyMap<string, string> } = {}) {
  rootRealPath ||= await realpath(repository);
  let target;
  try {
    if (dependency.specifier.startsWith('@mediamanager/plugin-sdk/')) {
      const manifest: unknown = JSON.parse(await readFile(path.join(repository, 'packages/plugin-sdk/package.json'), 'utf8'));
      const entry = isJsonObject(manifest) && isJsonObject(manifest.exports)
        ? manifest.exports['./' + dependency.specifier.slice('@mediamanager/plugin-sdk/'.length)] : undefined;
      if (typeof entry !== 'string') return { error: 'unknown-plugin-sdk-export' };
      target = path.resolve(repository, 'packages/plugin-sdk', entry);
    } else if (dependency.specifier.startsWith(runtimePrefix)) {
      const directory = path.join(repository, 'src'), member = dependency.specifier.slice(runtimePrefix.length);
      if (!member || member.split('/').some(part => !part || part === '.' || part === '..' || part.includes('\\'))) {
        return { error: 'invalid-runtime-subpath' };
      }
      target = path.resolve(directory, member);
      if (!isWithin(directory, target)) return { error: 'invalid-runtime-subpath' };
    } else if (dependency.kind === 'require') {
      if (dependency.specifier.startsWith('file:')) throw new Error('CommonJS file URL specifiers are unsupported.');
      target = createRequire(pathToFileURL(importer)).resolve(dependency.specifier);
    } else target = specifierBase(importer, dependency.specifier);
  }
  catch (error) {
    const detail = errorCode(error);
    if (detail === 'MODULE_NOT_FOUND') return { error: 'local-target-not-found' };
    return { error: `invalid-local-specifier:${detail}` };
  }
  try {
    const info = await lstat(target);
    if (!info.isFile() && !info.isSymbolicLink()) return { error: 'local-target-not-file' };
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { error: 'local-target-not-found' };
    throw error;
  }
  if (!isWithin(repository, target)) return { error: 'local-target-outside-repository' };
  if (await pathContainsLink(repository, target)) return { error: 'local-target-symbolic-link' };
  const targetRealPath = await realpath(target);
  if (!isWithin(rootRealPath, targetRealPath)) return { error: 'local-target-realpath-outside-repository' };
  const relative = path.relative(rootRealPath, targetRealPath).replaceAll('\\', '/');
  if (!/^(?:src|tests|tools|plugins|packages)\//u.test(relative)) return { error: 'local-target-outside-inventory-scope' };
  if (/\.(?:js|mjs|cjs)$/u.test(relative) || isValidationTypeScriptSource(relative)) {
    const known = knownEntries.get(relative.toLocaleLowerCase('en-US'));
    if (!known) return { error: 'local-source-not-in-inventory' };
    let knownRealPath;
    try { knownRealPath = await realpath(path.join(rootRealPath, ...known.split('/'))); }
    catch (error) { return { error: `known-source-unavailable:${errorCode(error)}` }; }
    if (path.relative(knownRealPath, targetRealPath) !== '') return { error: 'known-source-realpath-mismatch' };
    return { imported: known };
  }
  return path.extname(relative).toLowerCase() === '.json' || dependency.kind === 'asset' && path.extname(relative).toLowerCase() === '.wasm'
    ? { importedFile: relative } : { error: 'local-target-unsupported-extension' };
}
