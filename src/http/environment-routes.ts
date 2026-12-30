import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BindingError, booleanValue, httpError, noContent, notFound, queryValue } from './binding.js';
import { bindJsonModel, type JsonModelObjectRule, type JsonModelSchema } from './json-model-binding.js';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
import { nativeDirectoryName } from '../library/native-path.js';
import { clrTrim } from '../metadata/whitespace.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { isWithin } from '../storage/paths.js';
import type { Localization } from '../core/i18n.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { IdentityAccessMap, IdentityPrefix } from '../storage/identity-mapping.js';
import type { QueryValues } from './binding.js';
import type { RouteBindingContext, RouteRegistrar } from './route-contracts.js';

const validatePathModel = { type: 'object', reference: 'ValidatePath', clrType: 'Jellyfin.Api.Models.EnvironmentDtos.ValidatePathDto' } satisfies JsonModelObjectRule;
const validatePathSchema = { definitions: { ValidatePath: {
  defaults: { ValidateWritable: false, Path: null, IsFile: null },
  fields: {
    ValidateWritable: { type: 'boolean', clrType: 'System.Boolean' },
    Path: { type: 'string', clrType: 'System.String', nullable: true },
    IsFile: { type: 'boolean', clrType: 'System.Boolean', nullable: true },
  },
} } } satisfies JsonModelSchema;
const absentPathCodes: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EINVAL', 'ENAMETOOLONG', 'invalid-path']);
const pathApi = (value: string) => /^[A-Za-z]:|^\\/u.test(value) ? path.win32 : path.posix;

function requiredPath(query: QueryValues) {
  const value = queryValue(query, 'path');
  if (value == null || clrTrim(value) === '') throw new BindingError('path', 'The path field is required.');
  return value;
}

function bindDirectory(query: QueryValues) {
  const input = { path: '', includeFiles: false, includeDirectories: false }, errors: Record<string, string[]> = {};
  for (const name of ['path', 'includeFiles', 'includeDirectories'] as const) {
    const value = queryValue(query, name);
    try {
      if (name === 'path') {
        input.path = requiredPath(query);
      } else {
        if (value !== undefined && clrTrim(value) === '') throw new BindingError(name, `The value '${value}' is invalid.`);
        input[name] = booleanValue(value, name, false);
      }
    } catch (error) {
      if (!(error instanceof BindingError)) throw error;
      Object.assign(errors, error.errors);
    }
  }
  if (Object.keys(errors).length) {
    const error = new BindingError('', 'Directory request binding failed.'); error.errors = errors; throw error;
  }
  return input;
}

type EnvironmentFileSystem = Pick<StorageFileSystem, 'stat' | 'retainDirectory' | 'readdir' | 'identityMap'>;

function browseRoots(fileSystem: EnvironmentFileSystem | undefined) {
  const identityMap = fileSystem?.identityMap;
  if (identityMap == null) return [];
  if (!('exportState' in identityMap) || typeof identityMap.exportState !== 'function') {
    throw new TypeError('The storage identity map cannot export its roots.');
  }
  const state: ReturnType<IdentityAccessMap['exportState']> = identityMap.exportState();
  return state.prefixes.filter(prefix => prefix.style !== 'uri');
}

function parentPath(value: string, roots: readonly Pick<IdentityPrefix, 'identityRoot' | 'caseSensitive'>[]) {
  const api = pathApi(value);
  const normalizeRoot = (name: string) => api.normalize(name).replace(/[\\/]+$/u, '');
  const normalized = normalizeRoot(value);
  if (roots.some(({ identityRoot, caseSensitive }) => {
    if (api !== pathApi(identityRoot)) return false;
    const root = normalizeRoot(identityRoot);
    return caseSensitive ? normalized === root : ordinalIgnoreCaseEquals(normalized, root);
  })) return null;
  const parent = nativeDirectoryName(value, { windows: api === path.win32 });
  if (!parent && value.startsWith('\\')) {
    const candidate = value.slice(0, value.lastIndexOf('\\'));
    return clrTrim(candidate.replace(/^\\+/u, '')) ? candidate : null;
  }
  return api === path.posix && parent !== null ? parent.replace(/\/{2,}/gu, '/') : parent;
}

async function existingPath(fileSystem: EnvironmentFileSystem, identity: string | null | undefined, signal: AbortSignal) {
  if (identity == null || identity === '') return null;
  try { return await fileSystem.stat(identity, { signal }); }
  catch (error) {
    if (!(error instanceof AggregateError) && failureProperty(error, 'errors') === undefined && absentPathCodes.has(failureProperty(error, 'code'))) return null;
    throw error;
  }
}

async function validateWritable(fileSystem: EnvironmentFileSystem, directory: string, signal: AbortSignal) {
  const retained = fileSystem.retainDirectory(directory, { preserveMountRoots: true });
  const { fileSystem: owner } = retained;
  let target: string | undefined, published = false;
  await withCleanup(async () => {
    target = owner.accessPath(pathApi(directory).join(directory, randomUUID()));
    const atomic = owner.vfs.capabilities(target).atomicReplace === true;
    try {
      await owner.vfs.write(target, Buffer.alloc(0), { overwrite: false, atomic, size: 0n, signal });
      published = true;
    } catch (error) {
      published = failureProperty(failureProperty(error, 'details'), 'publicationConfirmed') === true;
      throw error;
    }
  }, [() => published && target !== undefined && owner.vfs.delete(target), () => retained.close()], 'Path validation and cleanup failed.');
}

function directoryFields(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BindingError('', 'A directory request is required.');
  const fields = new Map<string, string>();
  const supported = new Set(['path', 'includefiles', 'includedirectories', 'validatewriteable', 'isfile']);
  for (const [name, field] of Object.entries(value)) {
    const key = name.toLowerCase();
    if (!supported.has(key) || field == null) continue;
    if (typeof field !== 'string' && (key === 'path' || typeof field !== 'boolean'))
      throw new BindingError(name, 'Invalid directory option.');
    fields.set(key, String(field));
  }
  return fields;
}

function bindValidatePath(value: unknown, source: string, context: RouteBindingContext) {
  if (context.embyClient) {
    const fields = directoryFields(value);
    return { Path: requiredPath(fields), IsFile: booleanValue(fields.get('isfile'), 'IsFile', null),
      ValidateWritable: booleanValue(fields.get('validatewriteable'), 'ValidateWriteable', false) };
  }
  if (value === null) throw new BindingError('', 'A non-empty request body is required.');
  const dto = bindJsonModel(value, { schema: validatePathSchema, root: validatePathModel, source });
  if (dto == null) throw new TypeError('Expected a bound path validation DTO.');
  const { Path, IsFile, ValidateWritable } = dto;
  if (Path !== null && typeof Path !== 'string' || IsFile !== null && typeof IsFile !== 'boolean' || typeof ValidateWritable !== 'boolean') {
    throw new TypeError('Unexpected bound path validation property.');
  }
  return { Path, IsFile, ValidateWritable };
}

interface EnvironmentServices {
  fileSystem?: EnvironmentFileSystem;
  environmentFileSystem?: EnvironmentFileSystem;
  libraryBrowseRoots?(): ReadonlySet<string>;
  localization?: Pick<Localization, 'context'>;
}

/** EnvironmentController directory browsing uses the configured storage namespace. */
export function registerEnvironmentRoutes(add: RouteRegistrar, services: EnvironmentServices) {
  // When the caller supplies a separate media namespace, the picker must
  // enumerate and validate that same namespace without falling back to host paths.
  const { environmentFileSystem: fileSystem = services.fileSystem, localization } = services;
  const policy = 'FirstTimeSetupOrElevated';
  const storage = () => {
    if (!fileSystem) throw httpError(503, 'Storage is unavailable.');
    return fileSystem;
  };
  async function contents(input: ReturnType<typeof bindDirectory>, signal: AbortSignal) {
    // The designated controller treats a bare UNC server as an empty listing
    // before attempting filesystem enumeration, on every host platform.
    if (input.path.startsWith('\\\\') && input.path.lastIndexOf('\\') === 1) return [];
    let entries;
    try { entries = await storage().readdir(input.path, { withFileTypes: true, signal }); }
    catch (error) {
      const code = () => failureProperty(error, 'code');
      const status = failureProperty(error, 'status') ?? failureProperty(error, 'statusCode')
        // DirectoryInfo enumeration raises IOException for a file on Windows,
        // which the designated ExceptionMiddleware leaves at 500. On Unix the
        // same operation raises DirectoryNotFoundException and returns 404.
        ?? (code() === 'ENOENT' ? 404 : code() === 'ENOTDIR' ? (process.platform === 'win32' ? 500 : 404)
          : code() === 'invalid-path' ? 400 : undefined);
      if (status !== undefined && error instanceof Error && !Array.isArray(failureProperty(error, 'errors'))) {
        throw Object.assign(new Error(error.message, { cause: error }), { code: code(), status });
      }
      throw error;
    }
    const api = pathApi(input.path);
    const result = entries.filter(entry => entry.isDirectory() ? input.includeDirectories : input.includeFiles)
      .map(entry => ({ Name: entry.name, Path: api.resolve(input.path, entry.name), Type: entry.isDirectory() ? 'Directory' : 'File' }));
    const compare = new Intl.Collator(localization?.context?.culture || 'en-US').compare;
    return result.sort((left, right) => compare(left.Path, right.Path));
  }
  add('GET', '/Environment/DirectoryContents', async context => {
    const allowed = queryValue(context.query, 'purpose') === 'library' ? services.libraryBrowseRoots?.() : undefined;
    if (allowed) {
      const { path } = context.queryInput;
      const owner = storage();
      if (!(await existingPath(owner, path, context.signal))?.isDirectory()) return notFound();
      const resolved = owner.identityMap.resolve({ identityPath: path });
      const root = browseRoots(owner).filter(prefix => isWithin(resolved, prefix.accessRoot))
        .sort((a, b) => b.accessRoot.length - a.accessRoot.length)[0];
      if (!root || !allowed.has(root.identityRoot)) return notFound();
    }
    return contents(context.queryInput, context.signal);
  },
    { policy, bindQuery: bindDirectory });
  add('POST', '/Environment/DirectoryContents', context => context.embyClient
    ? contents(bindDirectory(directoryFields(context.body)), context.signal) : notFound(),
  { policy, body: true, allowForm: 'emby' });

  add('POST', '/Environment/ValidatePath', async ({ body, signal }) => {
    const { Path: identity, IsFile, ValidateWritable } = body;
    const fileSystem = storage();
    const entry = await existingPath(fileSystem, identity, signal);
    if (!entry || identity == null || (IsFile === true && !entry.isFile()) || (IsFile === false && !entry.isDirectory())) return notFound();
    if (IsFile == null && ValidateWritable) {
      if (!entry.isDirectory()) throw httpError(404, 'Path is not a directory.');
      await validateWritable(fileSystem, identity, signal);
    }
    return noContent();
  }, { policy, body: true, allowForm: 'emby', bodyParameter: 'validatePathDto', bodyType: validatePathModel.clrType,
    bindBody: bindValidatePath });

  add('GET', '/Environment/Drives', async ({ signal, query }) => {
    const owner = storage();
    // The setup picker can ask for media mounts only. Keep the general
    // environment browser available for server configuration directories.
    const allowed = queryValue(query, 'purpose') === 'library' ? services.libraryBrowseRoots?.() : undefined;
    const roots = new Set(browseRoots(owner).map(prefix => prefix.identityRoot).filter(root => !allowed || allowed.has(root)));
    const entries = [];
    for (const root of roots) if ((await existingPath(owner, root, signal))?.isDirectory()) {
      entries.push({ Name: root, Path: root, Type: 'Directory' });
    }
    return entries;
  }, { policy });

  add('GET', '/Environment/ParentPath', ({ queryInput }) => {
    const parent = parentPath(queryInput, browseRoots(fileSystem));
    return parent === null ? noContent() : parent;
  }, { policy, bindQuery: requiredPath });

  add('GET', '/Environment/DefaultDirectoryBrowser', () => ({}), { policy });
}
