import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Writable } from 'node:stream';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import { inside, inventory } from '../../src/migration/emby/files.js';
import { sendJellyfinDatabase } from '../../src/migration/jellyfin-stream.js';
import { nativeLibraryRoots } from '../../src/migration/library-storage-plan.js';
import { verifyMetadataVolume } from '../../src/migration/metadata-volume.js';
import { pathApi } from '../../src/migration/mounted-asset.js';
import { Input, InstanceTransferError, invalid, inventoryDigest, line, send, type InstanceGreeting, type Member } from './instance-channel.ts';
import { reconcileSkipperCopies, stageSkipperData } from './intro-skipper-data.ts';
import { jellyfinLayout, jellyfinSections } from './jellyfin-layout.ts';

type Layout = Awaited<ReturnType<typeof jellyfinLayout>>;
type Source = { entry: Member; file?: string; content?: Uint8Array };
const empty = (name: string): Source => ({ entry: { name, mode: 0o700, mtimeUs: '0', bytes: 0, sha256: null } });

export async function reviewInstanceSource(source: string, greeting: InstanceGreeting) {
  const layout = await jellyfinLayout(source, true, {}, process.env);
  if (layout.serverId !== greeting.serverId) invalid();
  await verifyMetadataVolume(layout.parent, layout.serverId, layout.paths.metadata, undefined, layout.paths.config, 'source');
  const library = await nativeLibraryRoots(layout.paths.data);
  if (library.unsupported || library.mounts.length !== greeting.libraries.length ||
    library.mounts.some(row => !greeting.libraries.includes(row.identityRoot) ||
      path.isAbsolute(row.identityRoot) && layout.roots.some(root => inside(root, row.identityRoot) || inside(row.identityRoot, root))))
    throw new Error('Review the original Jellyfin library paths on both hosts.');
  return layout;
}

// Keep a digest of the *unmodified* files as well. A change to a setting
// cleared for relocation must invalidate the transfer even if the projected
// XML, or the chosen copy of a private plugin database, did not change.
async function scan(layout: Layout, files?: Map<string, Source>) {
  const digest = createHash('sha256');
  for (const { relative, root, exclude } of jellyfinSections(layout)) {
    if (!root) {
      files?.set(relative, empty(relative));
      continue;
    }
    const info = await lstat(root, { bigint: true });
    const tree = await inventory(root, { exclude, attributes: true });
    digest.update(JSON.stringify([relative, root, String(info.dev), String(info.ino)]) + '\n');
    for (const item of ['', ...tree.directories, ...Object.keys(tree.members)]) {
      const name = item ? relative + '/' + item : relative;
      const sha256 = tree.members[item] ?? null;
      const { mode, mtimeUs } = tree.attributes[item];
      digest.update(JSON.stringify([name, sha256, mode, mtimeUs]) + '\n');
      if (!files) continue;
      const file = path.join(root, item);
      const bytes = sha256 ? (await lstat(file)).size : 0;
      files.set(name, { file, entry: { name, mode, mtimeUs, bytes, sha256 } });
    }
  }
  if (layout.xml && files) {
    const name = 'config/system.xml', content = layout.xml;
    files.set(name, { content, entry: { ...files.get(name)!.entry, bytes: content.byteLength,
      sha256: createHash('sha256').update(content).digest('hex') } });
  }
  return digest.digest('hex');
}

// Reconcile only the known private databases in scratch space. In
// particular, opening SQLite must never checkpoint a live source sidecar.
async function reconcile(files: Map<string, Source>, scratch: string, snapshot: Awaited<ReturnType<typeof stageSkipperData>>) {
  if (!snapshot.files.length) return;
  const base = 'data/data/introskipper', local = path.join(scratch, 'local');
  const suffixes = ['', '-wal', '-shm', '-journal'];
  const original = new Map<string, bigint>();
  await mkdir(local, { mode: 0o700 });
  for (const { name } of snapshot.files) {
    for (const suffix of suffixes) {
      const current = files.get(base + '/' + name + suffix);
      if (!current) continue;
      if (!current.file || !current.entry.sha256) invalid();
      const copy = path.join(local, name + suffix);
      await copyFile(current.file, copy);
      if (!suffix) original.set(name, (await lstat(copy, { bigint: true })).ino);
    }
  }
  const pg = path.join(scratch, 'pg');
  const issues = await reconcileSkipperCopies(local, pg, snapshot);
  if (issues.length) throw new Error('Resolve conflicting Intro Skipper databases before direct transfer.');
  if (!files.has(base)) files.set(base, empty(base));
  for (const { name, digest } of snapshot.files) {
    if ((await lstat(path.join(local, name), { bigint: true })).ino === original.get(name)) continue;
    const key = base + '/' + name, prior = files.get(key)?.entry, file = path.join(pg, name);
    for (const suffix of suffixes) files.delete(key + suffix);
    files.set(key, { file, entry: { name: key, mode: prior?.mode ?? 0o600, mtimeUs: prior?.mtimeUs ?? '0',
      bytes: (await lstat(file)).size, sha256: digest } });
  }
}

async function transmit({ entry, file, content }: Source, output: Writable) {
  if (content) return send(output, content);
  if (!file || !(await lstat(file)).isFile() || path.relative(await realpath(file), file)) invalid();
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    bytes += chunk.length;
    if (bytes > entry.bytes) invalid();
    hash.update(chunk);
    await send(output, chunk);
  }
  if (bytes !== entry.bytes || hash.digest('hex') !== entry.sha256) invalid();
}

export async function sendInstance(greeting: InstanceGreeting, source: string, database: PostgresDatabase,
  input: Input, output: Writable) {
  const layout = await reviewInstanceSource(source, greeting);
  const { serverId, programData, destination } = greeting;
  const relocation = { instanceStatePaths: { programData: layout.paths.data, metadata: layout.metadataIdentity },
    targetInstanceStatePaths: { programData, metadata: pathApi(programData).join(programData, 'metadata') } };
  const scratch = await mkdtemp(path.join(tmpdir(), 'mm-transfer-'));
  try {
    if (layout.roots.some(root => inside(root, scratch))) invalid();
    const files = new Map<string, Source>();
    const before = await scan(layout, files);
    let databaseBytes = 0, privateState = '';
    // Measure the exact projection without a sender-side database or
    // archive. This also ties any resumed file to this one catalog.
    const streamSha256 = await sendJellyfinDatabase(database, serverId, async block => { databaseBytes += block.length; },
      { relocation, async capture(snapshot) {
        const plugin = await stageSkipperData(snapshot, path.join(scratch, 'pg'));
        privateState = JSON.stringify(plugin);
        await reconcile(files, scratch, plugin);
      } });
    const entries = [...files.values()].map(item => item.entry).sort((a, b) => a.name < b.name ? -1 : 1);
    const header = { serverId, destination, databaseBytes, streamSha256, count: entries.length };
    const generation = inventoryDigest(header, entries);
    if (greeting.partial && greeting.partial !== generation) throw new InstanceTransferError('receiver-generation');
    await line(output, { ...header, generation });
    for (const entry of entries) await line(output, entry);
    const reply = await input.record();
    if (reply.generation !== generation) invalid();
    if (reply.problem === 'space' && reply.database === undefined) throw new InstanceTransferError('receiver-space');
    if (reply.problem !== undefined || typeof reply.database !== 'boolean') invalid();
    const wanted = Buffer.alloc(entries.length);
    let offset = 0, sent = 0, reused = 0;
    for await (const chunk of input.read(entries.length)) {
      wanted.set(chunk, offset);
      offset += chunk.length;
    }
    for (const [index, entry] of entries.entries()) {
      if (wanted[index] > 1 || wanted[index] && !entry.sha256) invalid();
      if (!entry.sha256) continue;
      if (!wanted[index]) { reused++; continue; }
      await transmit(files.get(entry.name)!, output);
      sent++;
    }
    let length = 0;
    const current = await sendJellyfinDatabase(database, serverId, async block => {
      length += block.length;
      if (length > databaseBytes) invalid();
      if (reply.database) await send(output, block);
    }, { relocation, async capture(snapshot) {
      if (JSON.stringify(await stageSkipperData(snapshot, path.join(scratch, 'check'))) !== privateState) invalid();
    } });
    if (current !== streamSha256 || length !== databaseBytes ||
      before !== await scan(await reviewInstanceSource(source, greeting))) invalid();
    await line(output, { seal: generation });
    return { generation, streamSha256, sent, reused };
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
