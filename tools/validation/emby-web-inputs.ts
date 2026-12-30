import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { hostedEmbyBasePlayer, hostedEmbyCatalog, hostedEmbyHlsImports, hostedEmbyMember, hostedEmbyOrigin,
  hostedEmbyVersion } from '../ci/fetch-emby-web.ts';
import { describeFile } from './file-inputs.ts';
import { isJsonObject } from './json-object.ts';
import { isWebFile, webFiles, webObject, webTreeFiles, type WebFile, type WebInput } from './web-file-manifest.ts';

/** Bind the unmodified hosted resources captured for this exact CI run. */
export async function embyWebInputs(environment = process.env) {
  const output = environment.MEDIAMANAGER_EMBY_WEB_INPUT_ROOT;
  const runtime = environment.MEDIAMANAGER_EMBY_WEB_ROOT;
  if (!output || !path.isAbsolute(output) || runtime !== path.join(output, 'runtime')) throw new Error('Emby Web requires its same-run input root.');
  const inputs: WebInput[] = [];
  const bind = async (filename: string, expected?: WebFile) => {
    const actual = await describeFile(filename);
    if (!actual.available || actual.kind !== 'file' || expected
      && (actual.bytes !== expected.bytes || actual.sha256 !== expected.sha256)) throw new Error(`Emby Web input is missing or changed: ${filename}`);
    inputs.push({ filename, bytes: actual.bytes, sha256: actual.sha256 });
    return actual;
  };
  const member = (relative: string) => hostedEmbyMember(output, relative);
  const receiptPath = member('receipts/input-receipt.json');
  await bind(receiptPath);
  const receipt = webObject(JSON.parse(await readFile(receiptPath, 'utf8')));
  if (receipt.schemaVersion !== 1 || receipt.kind !== 'emby-web' || receipt.status !== 'succeeded'
    || receipt.origin !== hostedEmbyOrigin
    || receipt.entryAndCatalogUnchanged !== true || receipt.clientInteractionValidated !== false) throw new Error('Emby Web capture is incomplete.');
  for (const [field, variable] of [['repository', 'GITHUB_REPOSITORY'], ['commit', 'GITHUB_SHA'], ['runId', 'GITHUB_RUN_ID'], ['runAttempt', 'GITHUB_RUN_ATTEMPT']]) {
    if (!environment[variable] || receipt[field] !== environment[variable]) throw new Error(`Emby Web evidence belongs to another run: ${field}`);
  }
  const producer = fileURLToPath(new URL('../ci/fetch-emby-web.ts', import.meta.url));
  if (!isWebFile(receipt.builder) || receipt.builder.path !== producer) throw new Error('Emby Web producer binding is missing.');
  await bind(producer, receipt.builder);
  if (!webFiles(receipt.externalResources) || receipt.externalResources.length !== 2) throw new Error('Emby Web startup dependencies are incomplete.');
  for (const resource of receipt.externalResources) {
    if (typeof resource.url !== 'string' || typeof resource.resolvedUrl !== 'string') throw new Error('Invalid external Emby Web input.');
    const requested = new URL(resource.url), resolved = new URL(resource.resolvedUrl);
    if (requested.protocol !== 'https:' || resolved.protocol !== 'https:'
      || requested.hostname !== 'www.gstatic.com' || resolved.hostname !== 'www.gstatic.com'
      || !/^external\/[01]\.js$/u.test(resource.path)) throw new Error('Invalid external Emby Web input.');
    await bind(member(resource.path), resource);
  }
  if (!isWebFile(receipt.runtimeManifest)) throw new Error('Emby Web resource manifest binding is missing.');
  const manifestPath = member(receipt.runtimeManifest.path);
  await bind(manifestPath, receipt.runtimeManifest);
  const manifest = webObject(JSON.parse(await readFile(manifestPath, 'utf8')));
  if (!webFiles(manifest.files)) throw new Error('Emby Web resource membership is incomplete.');
  const files = new Map(manifest.files.map(file => [file.path, file]));
  if (files.size !== manifest.files.length || !files.has('index.html') || !files.has('serviceworker.js')) {
    throw new Error('Emby Web resource membership is incomplete.');
  }
  for (const [name, group] of [['startup', receipt.bootstrapModules], ['editor', receipt.editorModules],
    ['plugin', receipt.pluginModules], ['wizard', receipt.wizardModules], ['subtitle', receipt.subtitleModules],
    ['HLS', receipt.hlsModules]] as const) {
    if (group && (!isJsonObject(group) || typeof group.source !== 'string' || !files.has(group.source) || !Array.isArray(group.resources)
      || group.resources.some((relative: unknown) => typeof relative !== 'string' || !files.has(relative)))) {
      throw new Error(`Emby Web ${name} dependencies are incomplete.`);
    }
  }
  const tree = await describeFile(runtime);
  if (!tree.available || tree.kind !== 'directory' || !tree.entriesSha256) throw new Error('Emby Web runtime is missing.');
  const names = webTreeFiles(tree);
  if (JSON.stringify(names.sort()) !== JSON.stringify(manifest.files.map(file => file.path).sort())) throw new Error('Emby Web resource membership changed.');
  inputs.push({ filename: runtime, sha256: tree.entriesSha256 });
  for (const file of manifest.files) await bind(hostedEmbyMember(runtime, file.path), file);
  if (files.has(hostedEmbyBasePlayer)) {
    const imports = hostedEmbyHlsImports(await readFile(hostedEmbyMember(runtime, hostedEmbyBasePlayer), 'utf8'));
    if (!isJsonObject(receipt.hlsModules) || receipt.hlsModules.source !== hostedEmbyBasePlayer
      || JSON.stringify(receipt.hlsModules.resources) !== JSON.stringify(imports)) {
      throw new Error('Emby Web HLS dependencies differ from the captured player.');
    }
  }
  const entry = await readFile(path.join(runtime, 'index.html'));
  if (hostedEmbyVersion(entry) !== receipt.version) throw new Error('The captured Emby Web version differs from the receipt.');
  const catalog = hostedEmbyCatalog(await readFile(path.join(runtime, 'serviceworker.js')));
  if (catalog.length !== receipt.catalogEntries || catalog.some(([relative, md5]) => typeof relative !== 'string' || files.get(relative)?.declaredMd5 !== md5)) {
    throw new Error('The captured Emby Web catalog differs from the manifest.');
  }
  return { root: output, runtime, receipt, inputs };
}
