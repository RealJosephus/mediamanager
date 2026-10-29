


import type { FileState } from '../../../../tools/validation/file-inputs.ts';
import type { blurayReferenceInputs } from '../../../../tools/validation/bluray-reference-inputs.ts';
import type { blurayMediaStreams } from '../../../../src/storage/bluray-probe-info.js';
import type { normalizeProbe } from '../../../../src/storage/probe-normalizer.js';
import type { NativeItemEntity } from '../../../../src/library/native-item-entity-contracts.js';
import assert from 'node:assert/strict';
import { link, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tableDefinition } from '../../../../src/database/model.js';
import { idKey, mapRecord } from '../../../../src/library/records.js';
import { describeFile } from '../../../../tools/validation/inventory.ts';
import { functionalJson } from '../real-dvd-current/scenario.mts';
export { functionalJson, libraryOptions, probeValues, technicalDto } from '../real-dvd-current/scenario.mts';

export type BlurayManifest = Awaited<ReturnType<typeof blurayReferenceInputs>>['manifest'];

export interface BlurayComponentCapture {
  inputSha256: string;
  actualManagedFileSystem: boolean;
  actualMediaEncoder: boolean;
  actualFfprobe: boolean;
  actualNativeBdInfo: boolean;
  proxy: { closed: boolean; requests: Array<{ Method: string; file: string }> };
  plan: { files: Array<{ virtualPath: string }> };
  selections: Array<{ files: string[] }>;
  probes: Array<{ file: string; information: ReturnType<typeof normalizeProbe> }>;
  actualDiscInfo: { RunTimeTicks: number | bigint; MediaStreams: ReturnType<typeof blurayMediaStreams> };
  sourceFiles: unknown;
  assemblies: Array<{ filename: string; sha256: string }>;
  chapterDefaults: Array<{ StartPositionTicks: number | bigint; ImageDateModified: string; ImagePath?: unknown; Name?: unknown }>;
}

export interface BlurayComponentObservation {
  label: string;
  receipt: unknown;
  raw: { bytes: number; sha256: string; base64: string };
  capture?: BlurayComponentCapture;
}

const order = (values: BlurayManifest) => values.toSorted((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const fields = (value: NativeItemEntity | null, names: string[]) => Object.fromEntries(names.map(name => [name, value![name] ?? null] as const));

export async function materializeBluray(supply: { manifest: BlurayManifest; mediaRoot: string }, disc: string) {
  await mkdir(disc);
  for (const member of supply.manifest) {
    const filename = path.join(disc, ...member.path.split('/'));
    if (member.kind === 'directory') await mkdir(filename, { recursive: true });
    else await link(path.join(supply.mediaRoot, ...member.path.split('/')), filename);
  }
  return verifyBluray(supply, disc);
}

export async function verifyBluray(supply: { manifest: BlurayManifest }, disc: string) {
  const tree = await describeFile(disc), actual: BlurayManifest = [];
  assert.ok(tree.available && tree.kind === 'directory');
  const walk = (entries: (FileState & { name: string })[] | undefined, parent = '') => {
    assert.ok(entries);
    for (const entry of entries) {
      const relative = parent ? parent + '/' + entry.name : entry.name;
      assert.ok(entry.available && (entry.kind === 'file' || entry.kind === 'directory'));
      if (entry.kind === 'file') {
        actual.push({ path: relative, kind: entry.kind, bytes: entry.bytes, sha256: entry.sha256 });
      } else {
        actual.push({ path: relative, kind: entry.kind, bytes: 0 });
        walk(entry.entries, relative);
      }
    }
  };
  walk(tree.entries);
  assert.deepEqual(order(actual), supply.manifest, 'The actual scanner must retain every supplied BDMV member and byte.');
  return { entries: actual, sha256: tree.entriesSha256 };
}

export async function configureStorage(root: string, mediaRoot: string) {
  const style = process.platform === 'win32' ? 'windows' : 'posix', caseSensitive = style === 'posix';
  const ancestors = path.join(root, 'empty-ancestors'); await mkdir(ancestors);
  const mountContract = { mounts: [{ mountId: 'real-bluray-instance', identityRoot: root, accessRoot: '/bluray-instance',
    pathStyle: style, caseSensitive, returnPolicy: 'required' }] };
  const filename = path.join(root, 'storage.json');
  await writeFile(filename, JSON.stringify({
    instances: [{ id: 'instance', type: 'local', config: { root, writable: true } },
      { id: 'disc', type: 'local', config: { root: mediaRoot, writable: false } },
      { id: 'ancestors', type: 'local', config: { root: ancestors, writable: false } }],
    mounts: [{ path: '/bluray-instance', instanceId: 'instance', capabilities: {
      create: true, replace: true, mkdir: true, delete: true, rename: true, atomicReplace: true } },
    { path: '/bluray-instance/media', instanceId: 'disc', capabilities: {} },
    { path: '/empty-ancestors', instanceId: 'ancestors', capabilities: {} }],
    prefixes: [{ identityRoot: root, accessRoot: '/bluray-instance', style, caseSensitive,
      returnAccess: 'Actual Blu-ray and isolated instance identities remain fixed throughout the exchange.' }],
    ignorePrefixes: [{ identityRoot: path.parse(root).root, accessRoot: '/empty-ancestors', style, caseSensitive,
      returnAccess: 'Only explicitly empty ancestors belong to this isolated Blu-ray scan.' }],
  }, null, 2) + '\n', { flag: 'wx' });
  return { filename, mountContract };
}

export async function discRows(database: { rows: (arg1: string, arg2: { where: { Path?: string; ItemId?: unknown } }) => PromiseLike<object[]> | object[] }, disc: string) {
  const rows = await database.rows('BaseItems', { where: { Path: disc } });
  assert.equal(rows.length, 1, 'The complete Blu-ray directory must produce one actual scanned Movie.');
  const row = rows[0] as { Id: unknown; RunTimeTicks: unknown }, item = mapRecord(row);
  assert.equal(item!.Type, 'Movie'); assert.equal(item!.VideoType === 'BluRay' || item!.VideoType === 3, true);
  assert.equal(item!.IsFolder, false); assert.ok((item!.RunTimeTicks as number) > 0); assert.ok((item!.Width as number) > 0 && (item!.Height as number) > 0);
  const relations: Partial<Record<string, object[]>> = {};
  for (const table of ['MediaStreamInfos', 'AttachmentStreamInfos', 'Chapters']) relations[table] =
    await database.rows(table, { where: { ItemId: row.Id } });
  assert.ok(relations.MediaStreamInfos!.some((stream) => (stream as object & Record<string, unknown>).StreamType === 1), 'The real Blu-ray must persist an actual video stream.');
  const technical = { item: { ...fields(item, ['Name', 'SortName', 'Path', 'MediaType', 'RunTimeTicks', 'Size', 'Width', 'Height',
    'TotalBitrate', 'Container', 'Timestamp', 'Video3DFormat', 'HasSubtitles', 'ProductionYear']), Id: idKey(item!.Id), VideoType: 'BluRay' },
    relations: Object.fromEntries(Object.entries(relations).map(([name, values]) => [name, values!.map((value) =>
      Object.fromEntries(tableDefinition(name).columns.filter(column => !column.generated).map(column =>
        [column.name, column.name === 'ItemId' ? idKey((value as Record<string, unknown>)[column.name]) : (value as Record<string, unknown>)[column.name]] as const)))] as const)) };
  return { row, relations, technical: functionalJson(technical) };
}
