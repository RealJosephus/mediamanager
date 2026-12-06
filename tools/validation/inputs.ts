import { failureProperty } from '../../src/core/operation-failure.ts';

import type { FileState } from './file-inputs.ts';
import type { SourceDependencies } from './dependency-closure.ts';
import path from 'node:path';
import { lstat, readFile, readdir, readlink, realpath } from 'node:fs/promises';
import { dependencyClosure, describeFile, filesIn } from './inventory.ts';
import { recordedInput, recordedInputMapPath, repositoryRoot, validationPath } from './paths.ts';
import { collageFontFiles } from '../../src/images/font-collection.js';
import { resolveCollageSystemFonts } from '../../src/images/system-fonts/index.js';
import { alistBuildInputs } from './alist-inputs.ts';
import { nativeBuildInputs, verifyNativeBuild } from './native-build-inputs.ts';
import { nativeInstanceInputs } from './native-instance-inputs.ts';
import { currentNativeSqliteInputs } from './current-native-sqlite-inputs.ts';
import { dvdReferenceInputs } from './dvd-reference-inputs.ts';
import { blurayReferenceInputs } from './bluray-reference-inputs.ts';
import { jellyfinWebInputs } from './jellyfin-web-inputs.ts';
import { embyWebInputs } from './emby-web-inputs.ts';
import { browserInputs } from './browser-inputs.ts';
import { currentEntriesReady, currentInputDigest, currentInputSchemaVersion, validCurrentInputReceipt } from './input-receipt.ts';

const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/iu.test(value);
// These reviewed manifests bind the bytes that their consumers execute or
// compare. Keep each contract at the actual caller/kind boundary: another kind
// imported by a shared loader is optional.
const executionManifests = new Map<string, readonly [string, string]>([
  ['tests/metadata/search-lookup.test.ts', ['current-oracle', 'tests/metadata/fixtures/metadata-search-lookup/current-profile.json']] as const,
  ['tests/core/parental-rating-unicode.test.ts', ['current-oracle', 'tests/core/fixtures/parental-rating-unicode/current-profile.json']] as const,
  ['tests/database/postgres-rating-unicode.test.ts', ['current-oracle', 'tests/core/fixtures/parental-rating-unicode/current-profile.json']] as const,
  ['tests/http/password-reset-consumer.test.ts', ['current-oracle', 'tests/http/fixtures/password-reset/current-profile.json']] as const,
  ['tests/http/mime-types.test.ts', ['current-oracle', 'tests/http/fixtures/mime-types-current/current-profile.json']] as const,
  ['tests/images/blurhash-resampling.test.ts', ['current-oracle', 'tests/images/fixtures/blurhash-current/current-profile.json']] as const,
  ['tests/images/jpeg-boundaries.test.ts', ['current-oracle', 'tests/images/fixtures/jpeg-boundaries-current/current-profile.json']] as const,
  ['tests/http/startup.test.ts', ['current-oracle', 'tests/http/fixtures/startup/current-profile.json']] as const,
  ['tests/core/native-charset.test.ts', ['current-oracle', 'tests/core/fixtures/native-charset/current-profile.json']] as const,
  ['tests/core/native-json-encoder.test.ts', ['current-oracle', 'tests/core/fixtures/native-json-encoder/current-profile.json']] as const,
  ['tests/library/collection-playlist-resolution.test.ts', ['current-oracle', 'tests/library/fixtures/collection-playlist-resolution/current-profile.json']] as const,
  ['tests/http/item-deletion.test.ts', ['current-oracle', 'tests/http/fixtures/item-deletion/current-profile.json']] as const,
  ['tests/http/item-deletion-postgres.test.ts', ['current-oracle', 'tests/http/fixtures/item-deletion/current-profile.json']] as const,
  ['tests/library/delete-dto-permission.test.ts', ['current-oracle', 'tests/library/fixtures/delete-dto-permission/current-profile.json']] as const,
  ['tests/library/native-item-cache.test.ts', ['current-oracle', 'tests/library/fixtures/native-item-cache/current-profile.json']] as const,
  ['tests/library/warm-item-deletion.test.ts', ['current-oracle', 'tests/library/fixtures/warm-item-deletion/current-profile.json']] as const,
  ['tests/http/warm-item-deletion.test.ts', ['current-oracle', 'tests/http/fixtures/warm-item-deletion/current-profile.json']] as const,
  ['tests/metadata/nfo-partial-reader.test.ts', ['current-oracle', 'tests/metadata/fixtures/nfo-partial-reader/current-profile.json']] as const,
  ['tests/metadata/nfo-scalar-provider.test.ts', ['current-oracle', 'tests/metadata/fixtures/nfo-scalar-provider/current-profile.json']] as const,
  ['tests/consumer-contracts/consumer-readers.test.ts', ['current-oracle', 'tests/consumer-contracts/fixtures/readers/current-profile.json']] as const,
  ['tests/metadata/local-xml-stream.test.ts', ['current-oracle', 'tests/metadata/fixtures/local-xml-save-current/current-profile.json']] as const,
  ['tests/library/channel-parent-latest-native.test.ts', ['current-oracle', 'tests/library/fixtures/channel-parent-latest/current-profile.json']] as const,
  ['tests/library/movie-similar.test.ts', ['current-oracle', 'tests/library/fixtures/movie-similar/current-profile.json']] as const,
  ['tests/library/postgres-collection-maintenance.test.ts', ['current-oracle', 'tests/library/fixtures/collection-source/current-profile.json']] as const,
  ['tests/library/book-photo-global.test.ts', ['current-oracle', 'tests/library/fixtures/book-photo-global/current-profile.json']] as const,
  ['tests/library/resolver-io-boundary.test.ts', ['current-oracle', 'tests/library/fixtures/resolver-io-current/current-profile.json']] as const,
  ['tests/library/global-scan.test.ts', ['current-oracle', 'tests/library/fixtures/global-scan-current/current-profile.json']] as const,
  ...['global-scan-runtime', 'scan-ignore-runtime']
    .map(kind => [`tests/library/${kind}.test.ts`, ['current-oracle', 'tests/library/fixtures/global-scan-runtime-current/current-profile.json']] as const),
  ['tests/library/library-configuration-mutations-native.test.ts', ['current-oracle', 'tests/library/fixtures/library-config-current/current-profile.json']] as const,
  ...['classification-filter-http', 'extra-placeholder-filter-http', 'image-type-filter-http', 'navigation-date-filter-http',
    'official-rating-filter-http', 'official-rating-range-http', 'rating-permissions-http', 'static-audio-source-evidence',
    'static-audio-source-permissions-http', 'static-source-permissions-http', 'tag-filter-http', 'tag-permissions-http']
    .map(kind => [`tests/library/${kind}.test.ts`, ['current-oracle', 'tests/library/fixtures/filter-http-current/current-profile.json']] as const),
  ['tests/metadata/photo-album-provider.test.ts', ['current-oracle', 'tests/metadata/fixtures/photo-album-cover-current/current-profile.json']] as const,
  ...['tests/metadata/photo-provider.test.ts', 'tests/metadata/photo-runtime.test.ts', 'tests/library/photo-dto.test.ts',
    'tests/metadata/custom-image-lifecycle.test.ts', 'tests/metadata/dynamic-image-host.test.ts']
    .map(consumer => [consumer, ['current-oracle', 'tests/metadata/fixtures/photo-current/current-profile.json']] as const),
  ...['book-comic-provider', 'book-comic-cover', 'book-comic-provenance']
    .map(kind => [`tests/metadata/${kind}.test.ts`, ['current-oracle', 'tests/metadata/fixtures/book-comic/current-profile.json']] as const),
  ['tests/metadata/book-runtime.test.ts', ['current-oracle', 'tests/metadata/fixtures/book-runtime-current/current-profile.json']] as const,
  ...['tests/metadata/book-dto.test.ts', 'tests/metadata/book-lifecycle.test.ts', 'tests/metadata/book-provider-order.test.ts',
    'tests/library/book-directory-source.test.ts']
    .map(consumer => [consumer, ['current-oracle', 'tests/metadata/fixtures/book-current/current-profile.json']] as const),
  ['tests/storage/archive-codec-provenance.test.ts', ['current-oracle', 'tests/storage/fixtures/archive-codec-current/current-profile.json']] as const,
  ['tests/storage/book-archives.test.ts', ['current-oracle', 'tests/storage/fixtures/book-archives/current-profile.json']] as const,
  ['tests/storage/deflate64-archives.test.ts', ['current-oracle', 'tests/storage/fixtures/deflate64-current/current-profile.json']] as const,
  ['tests/storage/rar-entry.test.ts', ['current-oracle', 'tests/storage/fixtures/rar-entry-current/current-profile.json']] as const,
  ['tests/core/server-identity.test.ts', ['current-oracle', 'tests/core/fixtures/server-identity/current-profile.json']] as const,
  ['tests/core/server-identity-runtime.test.ts', ['current-oracle', 'tests/core/fixtures/server-identity/current-profile.json']] as const,
  ['tests/users/native-guid-contract.test.ts', ['current-oracle', 'tests/users/fixtures/guid-contract/current-profile.json']] as const,
  ...['configuration-xml', 'configuration-file', 'configuration-runtime']
    .map(kind => [`tests/core/${kind}.test.ts`, ['current-oracle', 'tests/core/fixtures/configuration/current-profile.json']] as const),
  ['tests/http/api-keys.test.ts', ['current-oracle', 'tests/http/fixtures/api-keys/current-profile.json']] as const,
  ['tests/http/collections.test.ts', ['current-oracle', 'tests/http/fixtures/collections/current-profile.json']] as const,
  ['tests/http/library-structure.test.ts', ['current-oracle', 'tests/http/fixtures/library-structure-current/current-profile.json']] as const,
  ['tests/http/password-reset.test.ts', ['current-oracle', 'tests/http/fixtures/password-reset-http-current/current-profile.json']] as const,
  ...['quick-connect', 'quick-connect-runtime']
    .map(kind => [`tests/http/${kind}.test.ts`, ['current-oracle', 'tests/http/fixtures/quick-connect-current/current-profile.json']] as const),
  ['tests/consumer-contracts/date-roundtrip.test.ts', ['current-oracle', 'tests/consumer-contracts/fixtures/date-roundtrip-current/current-profile.json']] as const,
  ['tests/metadata/playlist-items.test.ts', ['current-oracle', 'tests/metadata/fixtures/playlist-items-current/current-profile.json']] as const,
  ...['local-xml-provider', 'nfo-episode-blocks']
    .map(kind => [`tests/metadata/${kind}.test.ts`, ['current-oracle', `tests/metadata/fixtures/${kind}/current-profile.json`]] as const),
]);
const sealedExecutionManifests = new Map<string, readonly [string, string]>([
  ['tests/images/splashscreen.test.ts', ['splashscreen-sources', 'tests/images/fixtures/splashscreen/files.json']],
  ['tests/library/collection-post-scan.test.ts', ['collection-task-sources', 'tests/library/fixtures/collection-post-scan/provenance.json']],
  ['tests/library/folder-validation-progress.test.ts', ['folder-progress-sources', 'tests/library/fixtures/folder-validation-progress/record.json']],
]);

export function executionManifestContract(consumer: string) {
  const contract = sealedExecutionManifests.get(consumer) ?? executionManifests.get(consumer);
  return contract ? { kind: contract[0], manifest: contract[1], loader: consumer } : null;
}

// Export the descriptor projection so changes to the loader contracts can be
// checked with small in-repository records, without requiring historical tools.
interface InputFileReference {
  filename: string;
  bytes?: number;
  sha256?: unknown;
  entriesSha256?: unknown;
}
interface ExecutionReference extends InputFileReference {
  recorded?: boolean;
  nested?: 'consumer-native' | 'consumer-record' | 'reader-record';
  sourceArchiveFallback?: boolean;
}
interface ConflictRecording {
  originalRecorder: InputFileReference;
  libraryManagerSource: InputFileReference;
  executableBindings: InputFileReference[];
  repetitions: InputFileReference[];
}
interface ExecutionManifests {
  currentOracle: { inputs: InputFileReference[] };
  splashscreen: { consumerSources: InputFileReference[] };
  collectionTask: { recorder?: InputFileReference; sources: Array<{ path: string; sha256: unknown }> };
  folderProgress: { sourceFiles: InputFileReference[] };
  conflict: { independentNativeAudit: InputFileReference; recordings: ConflictRecording[] };
  consumer: { files: Array<InputFileReference & { source: string }>; references: InputFileReference[] };
  readerLayout: { records: Array<InputFileReference & { kind: string }>; files: InputFileReference[] };
  consumerNative: { assemblies?: Array<Partial<InputFileReference>> };
  readerRecord: { sourceFiles: InputFileReference[]; dotnet: InputFileReference; jellyfinDll: InputFileReference; oracleAssembly: InputFileReference };
  identity: { reference: { sourceDatabase: InputFileReference }; preparationInputFiles: InputFileReference[];
    independentNativeAudits: InputFileReference[]; runtimeDirectory: InputFileReference; sdkDirectory: InputFileReference };
}

export function executionManifestReferences(contract: { kind: string; argument?: string }, manifest: unknown, filename: string) {
  const references: ExecutionReference[] = [], local = (name: string) => path.resolve(path.dirname(filename), name);
  const add = (descriptor: Partial<InputFileReference> | undefined, options: Omit<ExecutionReference, keyof InputFileReference> = {}) => {
    if (!descriptor || typeof descriptor.filename !== 'string') throw new Error('Invalid execution input descriptor.');
    references.push({ ...descriptor, filename: descriptor.filename, ...options });
  };
  if (contract.kind === 'current-oracle') {
    const content = manifest as ExecutionManifests['currentOracle'];
    for (const descriptor of content.inputs) add({ ...descriptor, filename: local(descriptor.filename) });
  } else if (contract.kind === 'splashscreen-sources') {
    const content = manifest as ExecutionManifests['splashscreen'];
    for (const source of content.consumerSources) add(source, { recorded: true });
  } else if (contract.kind === 'collection-task-sources') {
    const content = manifest as ExecutionManifests['collectionTask'];
    if (content.recorder) add({ ...content.recorder, filename: path.resolve(repositoryRoot, content.recorder.filename) });
    for (const source of content.sources) add({ filename: path.join('D:/jellyfin', source.path), sha256: source.sha256 }, { recorded: true });
  } else if (contract.kind === 'folder-progress-sources') {
    const content = manifest as ExecutionManifests['folderProgress'];
    for (const source of content.sourceFiles) add(source, { recorded: true });
  } else if (contract.kind === 'conflict') {
    const content = manifest as ExecutionManifests['conflict'];
    add(content.independentNativeAudit);
    for (const recording of content.recordings) {
      for (const descriptor of [recording.originalRecorder, recording.libraryManagerSource, ...recording.executableBindings,
        ...recording.repetitions]) add(descriptor);
    }
  } else if (contract.kind === 'consumer') {
    const content = manifest as ExecutionManifests['consumer'];
    for (const file of content.files) {
      add({ filename: local(file.filename), sha256: file.sha256 }, file.filename === 'native.json' ? { nested: 'consumer-native' } : {});
      add({ filename: file.source, sha256: file.sha256 });
    }
    for (const reference of content.references) add(reference,
      reference.filename.endsWith('/record.json') ? { nested: 'consumer-record' } : {});
  } else if (contract.kind === 'reader-layout') {
    const content = manifest as ExecutionManifests['readerLayout'];
    const record = content.records.find((record) => record.kind === contract.argument);
    add(record, { nested: 'reader-record' });
    for (const suffix of ['input', 'native', 'comparison']) {
      const name = `${contract.argument}-${suffix}.json`, descriptor = content.files.find((file) => file.filename === name);
      add({ ...descriptor, filename: local(name) });
    }
  } else if (contract.kind === 'consumer-native') {
    const content = manifest as ExecutionManifests['consumerNative'];
    for (const descriptor of content.assemblies ?? []) if (descriptor.filename) add(descriptor);
  } else if (contract.kind === 'consumer-record' || contract.kind === 'reader-record') {
    const content = manifest as ExecutionManifests['readerRecord'];
    for (const descriptor of content.sourceFiles) add(descriptor,
      contract.kind === 'consumer-record' ? { sourceArchiveFallback: true } : {});
    for (const descriptor of [content.dotnet, content.jellyfinDll, content.oracleAssembly]) add(descriptor);
  } else if (contract.kind === 'identity') {
    const content = manifest as ExecutionManifests['identity'];
    for (const descriptor of [content.reference.sourceDatabase, ...content.preparationInputFiles,
      ...content.independentNativeAudits, content.runtimeDirectory, content.sdkDirectory]) add(descriptor);
  } else throw new Error('Unknown execution manifest contract.');
  return references;
}

interface InputDependency extends SourceDependencies {
  services?: readonly string[];
  tools?: readonly string[];
  importedFiles?: readonly string[];
  declaredReferences: readonly { logicalPath: string; dynamic?: boolean; required?: boolean; available?: boolean; kind?: string; filename?: string }[];
  fixtureReferences?: readonly { filename: string }[];
}
interface PreflightInput {
  ready: boolean;
  services: readonly { name: string; filename?: string | null; available?: boolean; version?: unknown; errorCode?: unknown }[];
  tools: readonly { name: string; executable: string; available?: boolean; version?: unknown; errorCode?: unknown }[];
}
interface FontConfigurationBinding {
  filename: string;
  actual: string;
  linkTarget?: string;
  kind: 'file' | 'directory';
  entries?: FontConfigurationBinding[];
}
interface InputTarget {
  requiredReasons: Set<string>;
  expectedDigests: Set<string>;
  invalidDigest?: boolean;
}
interface CollectedInput {
  filename: string;
  requiredReasons: string[];
  required: boolean;
  available: boolean;
  kind?: string;
  sha256?: string;
  entriesSha256?: string;
  entries?: readonly (FileState & { name: string })[];
  bytes?: number;
  files?: readonly { path: string; bytes: number; sha256: string }[];
  error?: unknown;
  errorCode?: unknown;
  expectedDigests?: string[];
  expectedDigestMatched?: boolean;
  invalidExpectedDigest?: boolean;
}

export async function captureInputIdentity({ selected, dependencies, preflight, environment = process.env }: {
  selected: readonly string[];
  dependencies: { entries: readonly InputDependency[] };
  preflight: PreflightInput;
  environment?: NodeJS.ProcessEnv;
}) {
  const entries: CollectedInput[] = [];
  const captureProvisioned = async <Result>(reason: string, load: (arg: NodeJS.ProcessEnv) => Result) => {
    try { return await load(environment); }
    catch (error) {
      entries.push({ filename: reason, kind: 'provisioned-input', requiredReasons: [reason],
        required: true, available: false, error: failureProperty(error, 'message'), ...(Boolean(failureProperty(error, 'code')) && { errorCode: failureProperty(error, 'code') }) });
      return null;
    }
  };
  const closure = dependencyClosure(dependencies, selected);
  const targets = new Map<string, InputTarget>();
  const add = (filename: string, reason: string, required = true, expectedDigests: Iterable<string> = [], invalidDigest = false) => {
    if (!required) return;
    const absolute = path.resolve(repositoryRoot, filename);
    let target = targets.get(absolute);
    if (!target) {
      target = { requiredReasons: new Set(), expectedDigests: new Set() };
      targets.set(absolute, target);
    }
    target.requiredReasons.add(reason);
    target.invalidDigest ||= invalidDigest;
    for (const digest of expectedDigests) target.expectedDigests.add(digest);
  };
  const executionPinned = (filename: string) => ([...(targets.get(path.resolve(repositoryRoot, filename))?.requiredReasons ?? [])] as ReadonlyArray<string>)
    .some((reason: string) => /:execution-manifest(?::|$)/u.test(reason));
  if (closure.some(entry => /^src\/images\/user-view-collage\.[jt]s$/u.test(entry.path))) {
    for (const filename of collageFontFiles()) add(filename, 'runtime:collage-system-font');
  }
  // Importing this collector also imports the resolver's source. Resolve OS
  // policy only for actual consumers, never merely because that source is in
  // the dependency closure. The renderer opts in when it uses the new bridge.
  const usesSystemFonts = closure.some((entry) => ['tests/images/system-fonts-runtime.test.ts',
    'tests/validation/input-identity.test.ts'].includes(entry.path)
    || /^src\/images\/user-view-collage\.[jt]s$/u.test(entry.path)
      && entry.imports?.some(source => /^src\/images\/system-fonts\/index\.[jt]s$/u.test(source)));
  if (environment.MEDIAMANAGER_CI_ALIST_REFERENCE === 'true'
    && closure.some((entry) => entry.services?.includes('alist'))) {
    for (const input of await captureProvisioned('service:alist-build-input', alistBuildInputs) ?? []) {
      add(input.filename, 'service:alist-build-input', true, [input.sha256]);
    }
  }
  let systemFonts;
  if (usesSystemFonts) {
    const resolved = await resolveCollageSystemFonts();
    const bindConfiguration = async (filename: string, parents = new Set<string>()): Promise<FontConfigurationBinding> => {
      const actual = await realpath(filename), info = await lstat(actual), logical = await lstat(filename);
      const binding = { filename, actual, ...(logical.isSymbolicLink() ? { linkTarget: await readlink(filename) } : {}) };
      if (info.isFile()) {
        add(actual, 'runtime:collage-font-configuration');
        return { ...binding, kind: 'file' };
      }
      if (!info.isDirectory()) throw new Error('Fontconfig inputs must be files or include directories.');
      if (parents.has(actual)) throw new Error('Fontconfig input directories contain a symbolic-link cycle.');
      const ancestors = new Set([...parents, actual]), entries = [];
      for (const name of (await readdir(filename)).sort()) entries.push(await bindConfiguration(path.join(filename, name), ancestors));
      return { ...binding, kind: 'directory', entries };
    };
    const configurationBindings = [];
    for (const filename of resolved.configurationFiles) configurationBindings.push(await bindConfiguration(filename));
    systemFonts = { ...resolved, configurationBindings };
    // OS fontconfig entries and shared libraries commonly use symbolic links.
    // Resolve them on each capture and bind actual bytes; a retargeted link
    // therefore changes the input identity instead of bypassing file checks.
    for (const filename of systemFonts.files) add(await realpath(filename), 'runtime:collage-selected-font');
    for (const filename of systemFonts.libraryFiles ?? []) add(await realpath(filename), 'runtime:collage-font-library');
  }
  const dotnetExecutables = [...preflight.services.filter((service) => service.name === 'dotnet').map((service) => service.filename),
    ...preflight.tools.filter((tool) => tool.name === 'dotnet').map((tool) => tool.executable)].filter(Boolean);
  const usesDotnet = dotnetExecutables.length > 0 || closure.some((entry) => entry.services?.includes('dotnet') || entry.tools?.includes('dotnet'));
  if (usesDotnet && (environment.MEDIAMANAGER_CI_DOTNET_ROOT || environment.GITHUB_ACTIONS === 'true' && environment.DOTNET_INSTALL_DIR)) {
    if (![environment.MEDIAMANAGER_CI_DOTNET_ROOT, environment.DOTNET_INSTALL_DIR,
      environment.MEDIAMANAGER_DOTNET, environment.RUNNER_TEMP].every(value => typeof value === 'string' && path.isAbsolute(value))) {
      throw new Error('CI .NET provisioning requires a verified isolated installation and executable.');
    }
    const root = path.resolve(environment.MEDIAMANAGER_CI_DOTNET_ROOT!);
    if (path.relative(root, path.resolve(environment.RUNNER_TEMP!, 'mediamanager-dotnet')) !== ''
      || path.relative(root, path.resolve(environment.DOTNET_INSTALL_DIR!)) !== '') {
      throw new Error('CI .NET inputs must use the declared isolated runner installation.');
    }
    const executable = path.join(root, process.platform === 'win32' ? 'dotnet.exe' : 'dotnet');
    for (const directory of [root, ...['host', 'shared', 'sdk/10.0.401', 'packs'].map(name => path.join(root, name))]) {
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('CI .NET inputs require physical SDK and runtime directories.');
    }
    const executableInfo = await lstat(executable), installed = await realpath(executable);
    if (!executableInfo.isFile() || executableInfo.isSymbolicLink()) throw new Error('The isolated dotnet executable must be an ordinary file.');
    for (const selectedExecutable of [environment.MEDIAMANAGER_DOTNET, ...dotnetExecutables]) {
      if (path.relative(installed, await realpath(path.resolve(selectedExecutable!))) !== '') {
        throw new Error('CI .NET consumers must use the verified isolated executable.');
      }
    }
    // Bind the complete install, including reference packs and SDK manifests;
    // do not redirect historical .tools/dotnet recording paths into this build.
    add(root, 'runtime:dotnet-installation');
    add(executable, 'runtime:dotnet-executable');
  }
  // A shared fixture can be reached by several consumers. Deduplicate traversal
  // per consumer so every transitive input retains its actual dependency owners.
  const inspectedManifests = new Map<string, Set<string>>(), inspectedDirectories = new Map<string, Set<string>>();
  const directoryFiles = new Map<string, string[]>(), manifestContents = new Map<string, unknown>();
  function sharedSourceResource(filename: string) {
    const relative = path.relative(repositoryRoot, filename).replaceAll('\\', '/');
    return /^(?:src|packages|plugins)\//u.test(relative) && !relative.split('/').includes('fixtures');
  }
  function alreadyInspected(cache: Map<string, Set<string>>, filename: string, reason: string) {
    if (!cache.has(filename)) cache.set(filename, new Set());
    const consumers = cache.get(filename);
    if (consumers!.has(reason)) return true;
    consumers!.add(reason); return false;
  }
  async function bindDirectoryManifests(directory: string, reason: string, siblingOnly = false) {
    if (alreadyInspected(inspectedDirectories, directory + (siblingOnly ? '\0siblings' : '\0tree'), reason)) return;
    if (!directoryFiles.has(directory)) {
      try { directoryFiles.set(directory, await filesIn(directory)); }
      catch (error) { if (failureProperty(error, 'code') === 'ENOENT') directoryFiles.set(directory, []); else throw error; }
    }
    const files = directoryFiles.get(directory);
    // A file consumer can construct sibling filenames, but does not thereby
    // consume manifests belonging to every nested fixture in a shared root.
    // Explicit directory dependencies still bind their complete tree.
    for (const file of files!.filter((file) => file.endsWith('.json') && (!siblingOnly || path.dirname(file) === directory))) {
      await bindManifestReferences(file, reason);
    }
  }
  async function bindManifestReferences(filename: string, reason: string) {
    if (!filename.endsWith('.json') || alreadyInspected(inspectedManifests, filename, reason)) return;
    if (!manifestContents.has(filename)) {
      try { manifestContents.set(filename, JSON.parse(await readFile(filename, 'utf8'))); }
      catch (error) { if (failureProperty(error, 'code') === 'ENOENT' || error instanceof SyntaxError) manifestContents.set(filename, null); else throw error; }
    }
    const content = manifestContents.get(filename);
    if (content === null) return;
    const references = new Map<string, { logical: string; required: boolean; siblingDirectory: boolean; invalidDigest: boolean; expectedDigests: Set<string> }>();
    const reference = (target: string, descriptor: { logical: string; siblingDirectory: boolean; required: boolean; expectedDigests: readonly string[]; invalidDigest: boolean }) => {
      const previous = references.get(target), expectedDigests = new Set(previous?.expectedDigests ?? []);
      const required = descriptor.required === true;
      if (required) for (const digest of descriptor.expectedDigests ?? []) expectedDigests.add(digest.toLowerCase());
      references.set(target, { logical: required || previous?.required !== true ? descriptor.logical : previous.logical,
        required: required || previous?.required === true,
        siblingDirectory: (required && descriptor.siblingDirectory === true) || previous?.siblingDirectory === true,
        invalidDigest: (required && descriptor.invalidDigest === true) || previous?.invalidDigest === true, expectedDigests });
    };
    function visit(value: unknown, key?: string, owner?: Record<string, unknown>) {
      if (typeof value === 'string') {
        const logical = value.replaceAll('\\', '/');
        const declaredDigests = ['path', 'filename', 'root'].includes(key!) && owner
          ? ['sha256', 'entriesSha256'].filter(name => Object.hasOwn(owner, name)).map(name => owner[name]) : [];
        const requiredPin = owner?.required === true && declaredDigests.length > 0;
        const hashBound = declaredDigests.some(isDigest);
        const invalidDigest = requiredPin && !declaredDigests.every(isDigest);
        if (/^\.test-input\/(?:evidence|baselines|oracle|reference-instance)(?:\/|$)/u.test(logical)
          && !logical.split('/').includes('..') && !/[\r\n]/u.test(logical)) {
          const target = validationPath(logical, repositoryRoot, environment);
          reference(target, { logical, siblingDirectory: true, required: owner?.required === true,
            expectedDigests: declaredDigests.filter(isDigest), invalidDigest });
        } else {
          const sourcePath = ['sourceInstance', 'sourceDatabase', 'sourceRoot', 'initialDatabase', 'manifestPath'].includes(key!);
          const mapped = recordedInput(value, declaredDigests.filter(isDigest));
          const target = mapped?.filename ?? validationPath(value, repositoryRoot, environment);
          const local = path.relative(repositoryRoot, target).replaceAll('\\', '/');
          const workspaceInput = /^(?:\.agent-temp|\.tools|\.test-output)(?:\/|$)/u.test(local);
          const initializedRoot = key === 'root' && owner?.initializedFromEmpty === true;
          const absolute = path.isAbsolute(value) || /^[A-Za-z]:[\\/]/u.test(value);
          if (!/[\r\n]/u.test(value) && (((hashBound || requiredPin) && (absolute || workspaceInput)) || (workspaceInput && (sourcePath || initializedRoot)))) {
            // Explicit hash-bound/source descriptors are inputs; ordinary DTO Path values are business data.
            if (mapped) add(recordedInputMapPath, `${reason}:recorded-input-map`, owner?.required === true);
            reference(target, { logical: value, siblingDirectory: false, required: owner?.required === true,
              expectedDigests: [...declaredDigests.filter(isDigest), ...(mapped ? [mapped.sha256] : [])], invalidDigest });
          }
        }
      } else if (value && typeof value === 'object') {
        for (const [childKey, child] of Object.entries(value)) visit(child, childKey, value as Record<string, unknown>);
      }
    }
    visit(content);
    for (const [target, { logical, siblingDirectory, required, expectedDigests, invalidDigest }] of [...references].sort(([left], [right]) => left.localeCompare(right))) {
      add(target, `${reason}:manifest-reference:${logical}`, required, expectedDigests, invalidDigest);
      // Optional provenance is archive description, not an ancestry through
      // which nested `required: true` fields can re-enter current inputs.
      if (!required) continue;
      const description = await describeFile(target, { recursive: false });
      // A required dynamic manifest may own sibling references without making
      // the directory itself a separately protected current input.
      if (siblingDirectory && (description.kind === 'file' || path.extname(target))) {
        add(path.dirname(target), `${reason}:manifest-reference-directory`, false);
        await bindDirectoryManifests(path.dirname(target), reason, true);
      }
      if (description.available && description.kind === 'file') await bindManifestReferences(target, reason);
      if (description.available && description.kind === 'directory') await bindDirectoryManifests(target, reason);
    }
  }
  async function bindExecutionManifest(filename: string, consumer: string, contract: { kind: string; argument?: string; }) {
    const reason = `${consumer}:execution-manifest`;
    add(filename, reason);
    let content;
    try { content = JSON.parse(await readFile(filename, 'utf8')); }
    catch (error) { if (failureProperty(error, 'code') === 'ENOENT' || error instanceof SyntaxError) return; throw error; }
    for (const descriptor of executionManifestReferences(contract, content, filename)) {
      // Only an explicitly reviewed recordedInputPath consumer can relocate
      // evidence. Other contracts still read their original filename directly.
      let target = path.resolve(repositoryRoot, descriptor.filename!);
      const pins = (['sha256', 'entriesSha256'] as const).filter(key => Object.hasOwn(descriptor, key)).map(key => descriptor[key]);
      if (descriptor.recorded) {
        const mapped = pins.every(isDigest) ? recordedInput(descriptor.filename, pins) : null;
        target = mapped?.filename ?? validationPath(descriptor.filename!, repositoryRoot, environment);
        if (mapped) add(recordedInputMapPath, `${reason}:recorded-input-map`);
      }
      if (descriptor.sourceArchiveFallback && environment.MEDIAMANAGER_RECORDED_SOURCE_ARCHIVE && isDigest(descriptor.sha256)) {
        try { await lstat(target); }
        catch (error) {
          if (failureProperty(error, 'code') !== 'ENOENT') throw error;
          target = path.resolve(environment.MEDIAMANAGER_RECORDED_SOURCE_ARCHIVE, descriptor.sha256!);
        }
      }
      add(target, `${reason}:${descriptor.filename}`, true, pins.filter(isDigest).map(value => value.toLowerCase()),
        !pins.every(isDigest));
      if (descriptor.nested) await bindExecutionManifest(target, consumer, { kind: descriptor.nested });
    }
  }
  for (const { path: consumer } of closure) {
    const contract = executionManifestContract(consumer);
    if (!contract) continue;
    const consumerClosure = dependencyClosure(dependencies, [consumer]);
    if (!consumerClosure.some(entry => entry.path === contract.loader)) {
      throw new Error(`Reviewed execution input loader is missing from the dependency closure: ${consumer}`);
    }
    await bindExecutionManifest(path.resolve(repositoryRoot, contract.manifest), consumer, contract);
    if (contract.kind === 'conflict') await bindExecutionManifest(
      path.resolve(repositoryRoot, 'tests/library/fixtures/native-identity-inputs/binding.json'), consumer, { kind: 'identity' });
  }
  for (const entry of closure) {
    for (const importedFile of entry.importedFiles || []) {
      add(importedFile, `${entry.path}:imported-local-file`);
    }
    for (const reference of entry.declaredReferences.filter(reference => reference.required)) {
      if (!reference.dynamic) {
        add(reference.filename!, `${entry.path}:${reference.logicalPath}`);
        // A fixture's manifest may reference sibling files whose paths are constructed dynamically.
        if (reference.kind === 'file' && !sharedSourceResource(reference.filename!) && !executionPinned(reference.filename!)) {
          add(path.dirname(reference.filename!), `${entry.path}:fixture-directory`);
          await bindDirectoryManifests(path.dirname(reference.filename!), entry.path, true);
        }
        if (reference.available && reference.kind === 'directory') await bindDirectoryManifests(reference.filename!, entry.path);
        if (reference.available && reference.kind === 'file') await bindManifestReferences(reference.filename!, entry.path);
      } else {
        const prefix = reference.logicalPath.split(/\$\{|[?*]/u)[0];
        add(validationPath(prefix.endsWith('/') ? prefix : path.dirname(prefix), repositoryRoot, environment),
          `${entry.path}:dynamic-reference-directory`);
      }
    }
    for (const fixture of entry.fixtureReferences || []) {
      add(fixture.filename, `${entry.path}:local-fixture`);
      // A direct source resource read binds that file. Its directory can also
      // hold unrelated generated resources with their own required provenance.
      // An explicitly read manifest still binds its descriptors below.
      if (!sharedSourceResource(fixture.filename) && !executionPinned(fixture.filename)) {
        add(path.dirname(fixture.filename), `${entry.path}:local-fixture-directory`);
        await bindDirectoryManifests(path.dirname(fixture.filename), entry.path, true);
      }
      await bindManifestReferences(fixture.filename, entry.path);
    }
  }
  const usesCurrentNativeSqlite = environment.MEDIAMANAGER_CI_NATIVE_SQLITE === 'true'
    && closure.some((entry) => entry.services?.includes('currentNativeSqlite'));
  const usesNativeInstance = environment.MEDIAMANAGER_CI_NATIVE_INSTANCE === 'true'
    && closure.some((entry) => entry.services?.includes('nativeInstance'));
  const usesNativeReference = environment.MEDIAMANAGER_CI_NATIVE_REFERENCE === 'true'
    && (usesCurrentNativeSqlite || usesNativeInstance || closure.some((entry) => entry.services?.includes('jellyfinDll')));
  if (usesNativeReference) {
    for (const input of (await captureProvisioned('runtime:native-reference', nativeBuildInputs))?.inputs ?? []) {
      add(input.filename, `runtime:native-reference:${input.reason}`, true, input.sha256 ? [input.sha256] : []);
    }
  }
  const needs = (service: string) => closure.some((entry) => entry.services?.includes(service));
  const embyWeb = environment.MEDIAMANAGER_CI_EMBY_WEB === 'true';
  const jellyfinWeb = environment.MEDIAMANAGER_CI_WEB_CLIENTS === 'true';
  const provisioned: [boolean, string, (environment: NodeJS.ProcessEnv) => Promise<{ inputs: readonly { filename: string; sha256: string }[] }>][] = [
    [usesCurrentNativeSqlite, 'runtime:current-native-sqlite', currentNativeSqliteInputs],
    [!usesCurrentNativeSqlite && usesNativeInstance, 'runtime:native-instance', nativeInstanceInputs],
    [needs('dvdReference'), 'runtime:original-dvd', dvdReferenceInputs],
    [needs('blurayReference'), 'runtime:original-bluray', blurayReferenceInputs],
    [embyWeb && needs('embyWeb'), 'runtime:emby-web', embyWebInputs],
    [jellyfinWeb && needs('jellyfinWeb'), 'runtime:jellyfin-web', jellyfinWebInputs],
    [(embyWeb || jellyfinWeb) && needs('browser'), 'runtime:browser', browserInputs],
  ];
  for (const [needed, reason, load] of provisioned) {
    if (!needed) continue;
    for (const input of (await captureProvisioned(reason, load))?.inputs ?? []) add(input.filename, reason, true, [input.sha256]);
  }
  for (const service of preflight.services) {
    if (!service.filename) continue;
    add(service.filename, `service:${service.name}`);
    if (service.name === 'jellyfinDll') add(path.dirname(service.filename), 'service:jellyfin-runtime-directory');
    if (service.name === 'dotnet') {
      for (const directory of ['shared', 'host', 'sdk']) add(path.join(path.dirname(service.filename), directory), `service:dotnet-${directory}`);
    }
  }
  for (const tool of preflight.tools) {
    add(tool.executable, `tool:${tool.name}`);
    if (tool.name === 'dotnet') {
      for (const directory of ['shared', 'host', 'sdk']) add(path.join(path.dirname(tool.executable), directory), `tool:dotnet-${directory}`);
    }
    // Chocolatey shims declare the executable that they dispatch; bind both files.
    const shim = `${tool.executable}.shim`;
    try {
      const source = await readFile(shim, 'utf8');
      add(shim, `tool:${tool.name}-shim`);
      const target = /^path\s*=\s*"?([^"\r\n]+)"?\s*$/mu.exec(source)?.[1];
      if (target) add(target.trim(), `tool:${tool.name}-shim-target`);
    } catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
  }
  add(await realpath(process.execPath), 'runtime:node');
  add(path.join(repositoryRoot, 'node_modules'), 'runtime:node-modules');
  const browserRoot = typeof environment.PLAYWRIGHT_BROWSERS_PATH === 'string' ? path.resolve(environment.PLAYWRIGHT_BROWSERS_PATH) : null;
  for (const [filename, { requiredReasons, expectedDigests, invalidDigest }] of [...targets].sort(([left], [right]) => left.localeCompare(right))) {
    const description = await describeFile(filename, { workspaceLinks: filename === path.join(repositoryRoot, 'node_modules'),
      containedLinks: filename === browserRoot && requiredReasons.has('runtime:browser') ? browserRoot : undefined });
    const expected = [...expectedDigests].sort();
    const currentReasons = [...requiredReasons].sort();
    entries.push({ requiredReasons: currentReasons, required: true, ...description,
      ...(invalidDigest ? { invalidExpectedDigest: true } : {}),
      ...(expected.length || invalidDigest ? { expectedDigests: expected,
        expectedDigestMatched: !invalidDigest && expected.every(digest => digest === (description.sha256 ?? ('entriesSha256' in description ? description.entriesSha256 : undefined))) } : {}) });
  }
  const services = preflight.services.filter((service) => !service.filename).map((service) => ({ ...service }));
  const tools = preflight.tools.map(({ name, executable, available, version, errorCode }) => ({
    name, executable, available, version, ...(errorCode ? { errorCode } : {}),
  }));
  // Both strict captures retain the complete live source/toolchain check.
  // Instance launches separately verify only their actual execution inputs.
  // Preserve unavailable or digest-mismatched input receipts for diagnosis;
  // they cannot admit test execution and must not claim a full verification.
  if (usesNativeReference && currentEntriesReady(entries, preflight.ready)) {
    const reason = 'runtime:native-reference:live-designated-source';
    const verified = await captureProvisioned(reason, verifyNativeBuild);
    if (verified) {
      const source = verified.identityEntries.find(entry => entry.kind === 'designated-source-files');
      if (!source) throw new Error('Verified native inputs are missing the designated source files.');
      entries.push({ requiredReasons: [reason], required: true, ...source });
    }
  }
  entries.sort((left, right) => left.filename.localeCompare(right.filename));
  const identity = { schemaVersion: currentInputSchemaVersion,
    scope: 'Current release inputs for selected tests: required transitive local src/test/tool imports, imported local data files, declared/local fixture inputs, dynamic fixture siblings, explicitly required transitive JSON descriptors, configured native/runtime dependencies, Node modules and tool executables, plus service availability/version. Each required input identifies its consumers. Ordinary DTO paths are not interpreted as dependencies. Dynamic reads outside these inputs require separate evidence.',
    entries, services, tools, ...(systemFonts ? { systemFonts } : {}), preflightReady: preflight.ready,
    currentReleaseInputReady: currentEntriesReady(entries, preflight.ready) };
  const entriesSha256 = currentInputDigest(identity);
  return { ...identity, entriesSha256 };
}

export function inputsUnchanged(before: unknown, after: unknown) {
  return validCurrentInputReceipt(before) && validCurrentInputReceipt(after) && (before as { entriesSha256: string }).entriesSha256 === (after as { entriesSha256: string }).entriesSha256;
}
