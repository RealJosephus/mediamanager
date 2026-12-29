import path from 'node:path';
import { accessSync, constants as fsConstants, existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import recordedInputs from './recorded-inputs.json' with { type: 'json' };

export const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
export const recordedInputMapPath = fileURLToPath(new URL('./recorded-inputs.json', import.meta.url));

const recordedKey = (value: string | URL) => {
  const filename = (value instanceof URL ? fileURLToPath(value) : String(value)).replace(/^\/(?=[A-Za-z]:[\\/])/u, '');
  return /^[A-Za-z]:[\\/]/u.test(filename) && !/[\r\n\0]/u.test(filename)
    ? path.win32.normalize(filename).replaceAll('\\', '/').toLowerCase() : null;
};
type RecordedInput = Readonly<{ source: string; filename: string; sha256: string; bytes: number }>;
const recordedByPath = new Map<string, Map<string, RecordedInput>>();
const recordedTargets = new Map<string, RecordedInput>();
if (recordedInputs.schemaVersion !== 1 || !Array.isArray(recordedInputs.entries)) throw new Error('Invalid recorded-input relocation manifest.');
for (const entry of recordedInputs.entries) {
  const key = recordedKey(entry.source);
  if (!key || !/^[a-f0-9]{64}$/u.test(entry.sha256)
    || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0
    || typeof entry.target !== 'string' || !entry.target.startsWith('tests/fixtures/recorded-native/')
    || /[:\\\r\n\0]/u.test(entry.target) || entry.target.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('Invalid or conflicting recorded-input relocation.');
  }
  const versions = recordedByPath.get(key) ?? new Map<string, RecordedInput>(), target = recordedTargets.get(entry.target);
  if (versions.has(entry.sha256) || target && (target.sha256 !== entry.sha256 || target.bytes !== entry.bytes)) {
    throw new Error('Conflicting recorded-input identity.');
  }
  const bound = Object.freeze({ source: entry.source, filename: path.resolve(repositoryRoot, entry.target),
    sha256: entry.sha256, bytes: entry.bytes });
  versions.set(entry.sha256, bound); recordedByPath.set(key, versions); recordedTargets.set(entry.target, bound);
}

/** Locate byte-identical recording evidence. This deliberately does not affect
 * validationPath or validationExecutable, which locate executable runtimes. */
export function recordedInput(value: string | URL, expectedDigests: readonly string[] = []) {
  if (!Array.isArray(expectedDigests) || !expectedDigests.length
    || expectedDigests.some(digest => typeof digest !== 'string' || !/^[a-f0-9]{64}$/iu.test(digest))) return null;
  const expected = expectedDigests[0].toLowerCase();
  if (!expectedDigests.every(digest => digest.toLowerCase() === expected)) return null;
  const key = recordedKey(value);
  const entry = key && recordedByPath.get(key)?.get(expected);
  if (!entry) return null;
  let current = repositoryRoot;
  for (const part of path.relative(repositoryRoot, entry.filename).split(path.sep)) {
    current = path.join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) throw new Error('Recorded inputs cannot traverse symbolic links.');
    } catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') break; throw error; }
  }
  return entry;
}

export function recordedInputPath(value: string | URL, expectedDigests: readonly string[] = [], base = repositoryRoot, environment = process.env) {
  return recordedInput(value, expectedDigests)?.filename ?? validationPath(value, base, environment);
}

const roots = [
  ['.test-input/evidence/native-conflict-inputs', 'MEDIAMANAGER_NATIVE_CONFLICT_INPUT_ROOT'],
  ['.test-input/evidence/identity-inputs', 'MEDIAMANAGER_IDENTITY_INPUT_ROOT'],
  ['.test-input/evidence/item-filter-inputs', 'MEDIAMANAGER_ITEM_FILTER_INPUT_ROOT'],
  ['.test-input/evidence/user-view-inputs', 'MEDIAMANAGER_USER_VIEW_INPUT_ROOT'],
  ['.test-input/evidence/core-flow-20260926/reference', 'MEDIAMANAGER_VALIDATION_REFERENCE_ROOT'],
  ['.test-input/evidence/core-flow-20260926/initial.db', 'MEDIAMANAGER_TEST_NATIVE_SQLITE'],
  ['.test-input/baselines/jellyfin-current', 'MEDIAMANAGER_VALIDATION_JELLYFIN_ROOT'],
  ['.test-input/evidence', 'MEDIAMANAGER_VALIDATION_INPUT_ROOT'],
  ['.test-input/baselines', 'MEDIAMANAGER_VALIDATION_BASELINE_ROOT'],
  ['.test-input/oracle', 'MEDIAMANAGER_VALIDATION_ORACLE_ROOT'],
  ['.test-input/reference-instance', 'MEDIAMANAGER_TEST_NATIVE_INSTANCE'],
  ['.tools/dotnet', 'MEDIAMANAGER_DOTNET_ROOT'],
];

export function validationPath(value: string | URL, base = repositoryRoot, environment = process.env) {
  const filename = value instanceof URL ? fileURLToPath(value) : String(value);
  const absolute = path.resolve(base, filename);
  for (const [relative, variable] of roots) {
    const original = path.resolve(repositoryRoot, relative);
    const suffix = path.relative(original, absolute);
    if (suffix === '' || (!suffix.startsWith('..' + path.sep) && suffix !== '..' && !path.isAbsolute(suffix))) {
      return path.resolve(environment[variable] || original, suffix);
    }
  }
  return absolute;
}

export function validationFileUrl(value: string | URL, base: string | URL = pathToFileURL(repositoryRoot)) {
  const url = typeof value === 'string' && /^[A-Za-z]:[\\/]/u.test(value) ? pathToFileURL(value) : new URL(value, base);
  if (url.protocol !== 'file:') throw new TypeError('Validation input URLs must use file:.');
  const result = pathToFileURL(validationPath(url));
  if (url.pathname.endsWith('/') && !result.pathname.endsWith('/')) result.pathname += '/';
  return result;
}

export function validationExecutable(name: string, environment = process.env) {
  const variable = `MEDIAMANAGER_${name.toUpperCase()}`;
  const configured = environment[variable];
  if (configured) return path.resolve(repositoryRoot, configured);
  const searchPath = environment.PATH || environment.Path || '';
  const hasExtension = path.extname(name) !== '';
  const pathext = (environment.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const suffixes = process.platform === 'win32'
    ? (hasExtension ? ['', ...pathext] : [...pathext, ''])
    : [''];
  for (const directory of searchPath.split(path.delimiter).filter(Boolean)) {
    for (const suffix of suffixes) {
      const filename = path.resolve(directory.replace(/^"|"$/gu, ''), name + suffix.toLowerCase());
      try {
        if (!statSync(filename).isFile()) continue;
        if (process.platform !== 'win32') accessSync(filename, fsConstants.X_OK);
        return filename;
      } catch { continue; }
    }
  }
  return name;
}

export function validationOutputRoot(environment = process.env) {
  const root = path.resolve(repositoryRoot, environment.MEDIAMANAGER_VALIDATION_OUTPUT_ROOT || '.test-output/validation');
  assertIsolatedOutput(root, environment);
  return root;
}

function isWithin(root: string, filename: string) {
  const relative = path.relative(root, filename);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function isSameOrWithin(root: string, filename: string) {
  const relative = path.relative(root, filename);
  return relative === '' || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

// Recorders create new directories below the configured output root.  A
// lexical prefix check is insufficient because an existing child may be a
// junction or symlink to a reference/input directory (or anywhere else).
export function assertValidationOutputChild(filename: string, environment = process.env) {
  const root = validationOutputRoot(environment);
  const absolute = path.resolve(filename);
  if (!isWithin(root, absolute)
    || !isWithin(resolvedExistingAncestor(root), resolvedExistingAncestor(absolute))) {
    throw new Error('Validation output must be a child of the configured output root and cannot escape through links.');
  }
  return absolute;
}

function resolvedExistingAncestor(filename: string) {
  const suffix = [];
  let current = path.resolve(filename);
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    suffix.unshift(path.basename(current));
    current = parent;
  }
  return path.resolve(existsSync(current) ? realpathSync(current) : current, ...suffix);
}

export function assertIsolatedOutput(filename: string, environment = process.env) {
  const output = resolvedExistingAncestor(filename);
  const absoluteDirname = (value: string | undefined) => typeof value === 'string' && path.isAbsolute(value) ? path.dirname(value) : null;
  const protectedRoots = [
    environment.MEDIAMANAGER_JELLYFIN_SOURCE || path.resolve(repositoryRoot, '../jellyfin'),
    environment.MEDIAMANAGER_ALIST_SOURCE || path.resolve(repositoryRoot, '../alist'),
    environment.MEDIAMANAGER_NATIVE_BUILD_ROOT,
    environment.MEDIAMANAGER_NATIVE_INSTANCE_ROOT,
    environment.MEDIAMANAGER_ALIST_BUILD_ROOT,
    environment.MEDIAMANAGER_VALIDATION_INPUT_ROOT,
    environment.MEDIAMANAGER_ITEM_FILTER_INPUT_ROOT,
    environment.MEDIAMANAGER_USER_VIEW_INPUT_ROOT,
    environment.MEDIAMANAGER_IDENTITY_INPUT_ROOT,
    environment.MEDIAMANAGER_NATIVE_CONFLICT_INPUT_ROOT,
    environment.MEDIAMANAGER_VALIDATION_JELLYFIN_ROOT,
    environment.MEDIAMANAGER_VALIDATION_BASELINE_ROOT,
    environment.MEDIAMANAGER_VALIDATION_ORACLE_ROOT,
    environment.MEDIAMANAGER_TEST_NATIVE_INSTANCE,
    environment.MEDIAMANAGER_TEST_NATIVE_SQLITE && path.dirname(environment.MEDIAMANAGER_TEST_NATIVE_SQLITE),
    environment.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE && path.dirname(environment.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE),
    environment.MEDIAMANAGER_TEST_DVD_REFERENCE && path.dirname(path.dirname(environment.MEDIAMANAGER_TEST_DVD_REFERENCE)),
    environment.MEDIAMANAGER_TEST_BLURAY_REFERENCE && path.dirname(path.dirname(environment.MEDIAMANAGER_TEST_BLURAY_REFERENCE)),
    environment.MEDIAMANAGER_JELLYFIN_WEB_BUILD_ROOT,
    environment.MEDIAMANAGER_EMBY_WEB_INPUT_ROOT,
    environment.PLAYWRIGHT_BROWSERS_PATH,
    environment.MEDIAMANAGER_VALIDATION_REFERENCE_ROOT,
    environment.MEDIAMANAGER_DOTNET_ROOT,
    absoluteDirname(environment.MEDIAMANAGER_JELLYFIN_DLL),
    absoluteDirname(environment.MEDIAMANAGER_DOTNET),
    absoluteDirname(environment.MEDIAMANAGER_ALIST_EXECUTABLE),
    absoluteDirname(environment.MEDIAMANAGER_WEBDAV_EXECUTABLE),
    absoluteDirname(environment.MEDIAMANAGER_FFMPEG),
    absoluteDirname(environment.MEDIAMANAGER_FFPROBE),
    absoluteDirname(environment.MEDIAMANAGER_OPENSSL),
    absoluteDirname(environment.MEDIAMANAGER_SSH),
    absoluteDirname(environment.MEDIAMANAGER_BROWSER_EXECUTABLE),
  ].filter((value): value is string => Boolean(value));
  for (const root of protectedRoots) {
    const protectedRoot = resolvedExistingAncestor(root);
    if (isSameOrWithin(protectedRoot, output) || isSameOrWithin(output, protectedRoot)) {
      throw new Error('Validation output must be outside reference, validation input, native input and runtime directories.');
    }
  }
}
