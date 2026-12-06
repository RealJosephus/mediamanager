import { observationVariants } from '../../tests/helpers/observation-variants.ts';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { json, removeOwned, tree } from './materials.ts';
import { windowsNativeBuildInputs } from './windows-native-build-inputs.ts';
import { readWindowsNativeGraph } from './windows-native-graph.ts';
import { readNativeSourceArchive } from './native-source-archive.ts';

const namedNotice = (name: string) => /(?:^|\/)LICENSES\//iu.test(name)
  || /(?:^|[._-])(?:licen[cs]e|copying|notices?|copyright|authors|patents)(?:[._-]|$)/iu.test(path.posix.basename(name))
  || ['ftl.txt', 'gplv2.txt', 'readme.ijg'].includes(path.posix.basename(name).toLowerCase());
const sameSet = <Entry>(a: Iterable<Entry>, b: unknown) => isDeepStrictEqual([...a].toSorted(), [...(b as Iterable<unknown>)].toSorted());

export async function readWindowsNativeAggregateSources(root: string, files?: ({ path: string; kind: string; target: string; } | { bytes: number; sha256: string; path: string; })[] | { path: unknown; kind: unknown; bytes: unknown; sha256: unknown; }[]) {
  const directory = 'tools/release/source-materials';
  files ??= await tree(root, directory);
  const entries = new Map(files.map((file) => [file.path, file] as const));
  const pin = (source: { path: string;  bytes?: unknown; sha256?: unknown; }) => {
    const file = source && entries.get(path.posix.join(directory, source.path));
    if (!file || observationVariants(file).kind || observationVariants(file).bytes !== source.bytes || observationVariants(file).sha256 !== source.sha256) throw new Error('Windows native aggregate source is missing or changed: ' + source?.path);
  };
  const read = async (source: { path: string }) => { pin(source); return await readFile(path.join(root, directory, source.path)); };
  const offer = await json(path.join(root, directory, 'source-offer.json'));
  const catalog = JSON.parse((await read(offer.windowsNativeAggregateSources)).toString('utf8'));
  const inputs = await windowsNativeBuildInputs(root);
  if (catalog.buildInputs.path !== 'windows-native-aggregate-sources/build-inputs.json') throw new Error('Windows native aggregate build input profile changed.');
  await read(catalog.buildInputs);
  const graph = await readWindowsNativeGraph(root, catalog, read, inputs);
  const required = graph.required;
  if (!required.size || catalog.sources.length !== required.size || new Set(catalog.sources.map((source: { file: unknown; sha256: unknown }) => source.file + ':' + source.sha256)).size !== required.size) {
    throw new Error('Actual selected Windows native source container set is incomplete.');
  }
  const full = JSON.parse((await read(offer.nativeFullSources)).toString('utf8')), posix = JSON.parse((await read(offer.nativeAggregateSources)).toString('utf8')), native = JSON.parse((await read(offer.nativePackages)).toString('utf8'));
  const versionPin = native.sharpNativeNotices.platforms.find((platform: { platform: string; architecture: string }) => platform.platform === 'win32' && platform.architecture === 'x64')?.versions;
  if (!versionPin || !isDeepStrictEqual(JSON.parse((await read(versionPin)).toString('utf8')), graph.receipt.windowsVersions.values)) throw new Error('Windows native source graph differs from the current constituent version declarations.');
  const old = new Map([[offer.nativeFullSources.path, full.sources], [offer.nativeAggregateSources.path, posix.components], [offer.nativePackages.path, native.sharpNativeNotices.components]] satisfies [unknown, unknown][]);
  const checked = [];
  for (const source of catalog.sources) {
    const chosen = required.get(source.file + ':' + source.sha256);
    if (!chosen || !isDeepStrictEqual(source.packages, chosen.packages) || source.archive.sha256 !== chosen.sha256) throw new Error('Windows native source differs from its actual selected container.');
    pin(source.archive);
    if (source.origin) {
      const previous = old.get(source.origin.catalog)?.find((previous: { name: unknown }) => previous.name === source.origin.name);
      if (!previous?.archive || ['path', 'bytes', 'sha256'].some(field => previous.archive[field] !== source.archive[field])) {
        throw new Error('Reused Windows native source differs from the actually held original container.');
      }
    } else {
      const acquisition = JSON.parse((await read(source.httpReceipt)).toString('utf8'));
      if (!isDeepStrictEqual(acquisition.selectedSource, chosen) || ![chosen.url, chosen.url2].filter(Boolean).includes(acquisition.http.requestedUrl)
        || acquisition.http.status !== 200 || acquisition.http.bytes !== source.archive.bytes || acquisition.http.sha256 !== chosen.sha256) {
        throw new Error('Additional Windows native source differs from its original response and actual recipe checksum.');
      }
    }
    const members = JSON.parse((await read(source.members)).toString('utf8'));
    if (!source.root.endsWith('/') || source.root.startsWith('/') || source.root.split('/').some((part: unknown) => part === '.' || part === '..')
      || source.packages.some((name: unknown) => graph.receipt.selected.find((node: { package: unknown }) => node.package === name)?.subdir !== source.root.slice(0, -1))
      || members.some((member: { path: string; kind: string; bytes: number }) => !member.path.startsWith(source.root) && member.path.replace(/\/$/u, '') !== source.root.slice(0, -1)
        || /[\\\r\n\0]/u.test(member.path) || member.path.split('/').some((part) => part === '.' || part === '..')
        || !['file', 'directory', 'symlink'].includes(member.kind) || !Number.isSafeInteger(member.bytes) || member.bytes < 0)) {
      throw new Error('Windows native original source members differ from the actual recipe extraction root.');
    }
    const notices = members.filter((member: { kind: string; path: string }) => member.kind === 'file' && namedNotice(member.path)).map((member: { path: unknown }) => member.path);
    if (!sameSet(notices, source.notices.map((notice: { member: unknown }) => notice.member))) throw new Error('Windows native original notice set is incomplete.');
    checked.push({ ...source, members });
  }
  await read(catalog.instructions);
  const parent = path.join(root, '.test-output'); await mkdir(parent, { recursive: true });
  const work = await mkdtemp(path.join(parent, 'windows-native-source-reader-')); let primary, failed = false;
  try {
    for (const source of checked) {
      const cwd = path.join(work, source.packages[0]); await mkdir(cwd);
      const contents = await readNativeSourceArchive(path.join(root, directory, source.archive.path), source.members, source.notices.map((notice: { member: unknown }) => notice.member), cwd);
      for (const notice of source.notices) {
        if (!contents.get(notice.member)?.equals(await read(notice))) throw new Error('Windows native original notice differs from its complete archive member.');
      }
    }
  } catch (error) { failed = true; primary = error; }
  try { await removeOwned(parent, work); }
  catch (error) {
    if (failed) throw new AggregateError([primary, error], 'Windows native source reading and cleanup failed.', { cause: primary });
    throw error;
  }
  if (failed) throw primary;
  return { catalogPath: path.posix.join(directory, offer.windowsNativeAggregateSources.path), catalog, graph, inputs, sources: checked };
}

export async function windowsNativeAggregateSourceMaterials(root: string, files: Array<{ path: string; kind: string; target: string; } | { bytes: number; sha256: string; path: string; }>) {
  const state = await readWindowsNativeAggregateSources(root, files);
  return { path: state.catalogPath, limitations: state.catalog.limitations, selectedNativeNodes: state.graph.receipt.selected.length,
    suppliedContainers: state.sources.length, selectedOriginalPatches: state.graph.patches.size };
}
