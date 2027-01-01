import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, lstat, mkdir, open, readFile, readdir, rename, rm, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { inspectInstanceConfiguration } from '../../src/configuration.js';
import { isServerIdentity } from '../../src/core/server-identity.js';
import { nativeModel } from '../../src/database/model.js';
import { receivedSqliteFiles, recoverReceivedSqlite } from '../../src/migration/database-transfer.js';
import { directory, exists, fileHash, inside, inventory, setMetadataTimes } from '../../src/migration/emby/files.js';
import { discoverInstanceState } from '../../src/migration/instance-state.js';
import { verifyJellyfinAssets } from '../../src/migration/jellyfin-assets.js';
import { receiveJellyfinDatabase } from '../../src/migration/jellyfin-stream.js';
import { nativeLibraryRoots, reviewMediaDirectory } from '../../src/migration/library-storage-plan.js';
import { acquireOperationLease } from '../../src/migration/operation-lease.js';
import { digestPattern, Input, instanceFormat, InstanceTransferError, invalid, inventoryDigest, line, mainCatalog, maxEntries, member, send,
  type InstanceGreeting, type Member, type Offer } from './instance-channel.ts';

type Settings = { output: string; serverId: string; libraries: string };
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const catalogFile = 'catalog.json';
const stateFile = 'transfer.json';
const temporary = '.incoming';
const staging = '.receiving';

async function regular(filename: string) {
  const info = await lstat(filename, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n) invalid();
  return info;
}

async function control(filename: string): Promise<Record<string, unknown>> {
  if ((await regular(filename)).size > 65536n) invalid();
  const value = JSON.parse(await readFile(filename, 'utf8'));
  if (!value || Array.isArray(value) || typeof value !== 'object') invalid();
  return value;
}

async function space(parent: string) {
  const { bavail, bsize } = await statfs(parent, { bigint: true });
  if (bsize <= 0n) invalid();
  return { available: bavail * bsize, block: bsize };
}

async function ownership(output: string, destination: string) {
  await directory(output);
  const saved = await control(path.join(output, stateFile));
  const root = await lstat(output, { bigint: true });
  const { generation, sql } = saved;
  if (saved.destination !== destination || saved.root !== [root.dev, root.ino].join('/') ||
    typeof generation !== 'string' || !digestPattern.test(generation) ||
    sql !== undefined && typeof sql !== 'string') invalid();
  const live = await exists(path.join(output, 'instance'));
  const complete = await exists(path.join(output, catalogFile));
  const allowed = [stateFile, catalogFile, live ? 'instance' : staging];
  if (live && !complete) invalid();
  if (!live) allowed.push(temporary);
  if (sql !== undefined) {
    const files = receivedSqliteFiles(sql);
    if (!complete) allowed.push(...files, '.catalog-' + sql);
  }
  if ((await readdir(output)).some(name => !allowed.includes(name))) invalid();
  return { generation, sql, root: saved.root };
}

// Only operator-selected local paths may cause reads on the receiving host.
// The sender cannot add mounts by sending a different library definition.
async function destination({ output, serverId, libraries }: Settings) {
  if (!isServerIdentity(serverId) || !path.isAbsolute(output) || path.resolve(output) !== output ||
    output === path.parse(output).root || /^(?:\\\\|\/\/)/u.test(output) || !path.isAbsolute(libraries) ||
    inside(output, libraries) || (await regular(libraries)).size > 65536n) invalid();
  const parent = await directory(path.dirname(output));
  await access(parent, constants.W_OK | constants.X_OK);
  const stat = await lstat(parent, { bigint: true });
  if (!stat.ino) invalid();
  const rows: unknown = JSON.parse(await readFile(libraries, 'utf8'));
  if (!Array.isArray(rows) || rows.length > 1024) invalid();
  const folders: (Awaited<ReturnType<typeof reviewMediaDirectory>> & { identityRoot: string })[] = [];
  for (const row of rows) {
    const root = row?.root;
    if (typeof root !== 'string' || path.resolve(root) !== root || !path.isAbsolute(root) ||
      /^(?:\\\\|\/\/)/u.test(root) || inside(root, output) || inside(output, root) ||
      folders.some(entry => entry.root === root)) invalid();
    const folder = await reviewMediaDirectory(root);
    if (!folder.directoryId || folder.status === 'empty' && row.allowEmpty !== true) invalid();
    folders.push({ ...folder, identityRoot: root });
  }
  const identity = hash([instanceFormat, serverId, output, String(stat.dev), String(stat.ino), folders]);
  return { identity, folders, parent };
}

async function readOffer(input: Input, greeting: InstanceGreeting) {
  const { count, databaseBytes, streamSha256, generation, destination, serverId } = await input.record();
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > maxEntries ||
    typeof databaseBytes !== 'number' || !Number.isSafeInteger(databaseBytes) || databaseBytes < 1 ||
    typeof streamSha256 !== 'string' || !digestPattern.test(streamSha256) ||
    typeof generation !== 'string' || !digestPattern.test(generation) ||
    greeting.partial && greeting.partial !== generation || destination !== greeting.destination || serverId !== greeting.serverId) invalid();
  const offer: Offer = { serverId, destination, databaseBytes, streamSha256, count, generation };
  const entries: Member[] = [];
  for (let i = 0; i < count; i++) entries.push(member(await input.record()));
  if (inventoryDigest(offer, entries) !== generation) invalid();
  return { offer, entries };
}

async function checkTree(root: string, entries: Member[], catalog?: string, complete = false) {
  const saved = new Set<string>();
  const expected = new Map(entries.map(entry => [entry.name, entry.sha256]));
  if (catalog) expected.set(mainCatalog, catalog);
  if (await exists(root)) {
    const contents = await inventory(await directory(root));
    for (const name of contents.directories) {
      if (expected.get(name) !== null) invalid();
      saved.add(name);
    }
    for (const [name, digest] of Object.entries(contents.members)) {
      if (expected.get(name) !== digest) invalid();
      await regular(path.join(root, name));
      saved.add(name);
    }
  }
  if (complete && saved.size !== expected.size) invalid();
  return saved;
}

async function receiveFile(input: Input, entry: Member, partial: string, file: string) {
  const digest = createHash('sha256');
  const handle = await open(partial, 'wx', 0o600);
  try {
    for await (const chunk of input.read(entry.bytes)) {
      digest.update(chunk);
      await handle.writeFile(chunk);
    }
    await handle.sync();
  } finally { await handle.close(); }
  if (digest.digest('hex') !== entry.sha256 || await exists(file)) invalid();
  await rename(partial, file);
}

async function assertInstance(root: string, greeting: InstanceGreeting, folders: Awaited<ReturnType<typeof destination>>['folders']) {
  const programData = path.join(root, 'data'), metadata = path.join(programData, 'metadata');
  const settings = await inspectInstanceConfiguration(root);
  if (settings.serverId !== greeting.serverId || path.relative(settings.metadataPath, metadata) ||
    settings.configuration.MetadataPath || settings.configuration.CachePath) invalid();
  const library = await nativeLibraryRoots(programData);
  if (library.unsupported || library.mounts.length !== folders.length ||
    library.mounts.some(row => !folders.some(folder => folder.root === row.identityRoot))) invalid();
  const state = await discoverInstanceState({ instanceRoot: root });
  if (state.identity.serverId !== greeting.serverId) invalid();
  await verifyJellyfinAssets(path.join(root, mainCatalog), { programData, metadata, folders,
    programDataIdentity: greeting.programData, metadataIdentity: path.join(greeting.programData, 'metadata') });
}

// The disk selected by the operator owns the only new tree. Completed
// members are reused only after hashing. Interrupted bytes never have the
// final member name, even if the SSH transport dies during a write.
export async function receiveInstance(settings: Settings, source: AsyncIterable<Uint8Array>, out: Writable) {
  const { output, serverId } = settings;
  const reviewed = await destination(settings);
  const lease = await acquireOperationLease(output, { label: 'Instance receipt' });
  try {
    const target = path.join(output, 'instance'), stage = path.join(output, staging);
    const state = path.join(output, stateFile), catalog = path.join(output, catalogFile);
    const part = path.join(output, temporary);
    let owner = await exists(output) ? await ownership(output, reviewed.identity) : undefined;
    const partial = owner?.generation;
    const sql = owner ? owner.sql : randomUUID();
    const greeting: InstanceGreeting = { receiver: instanceFormat, serverId, output, programData: path.join(target, 'data'),
      destination: reviewed.identity, libraries: reviewed.folders.map(folder => folder.root),
      availableBytes: String((await space(reviewed.parent)).available), partial };
    await line(out, greeting);
    const input = new Input(source);
    if (await input.eof()) return { review: true };
    const { offer, entries } = await readOffer(input, greeting);
    if (owner && hash(await ownership(output, reviewed.identity)) !== hash(owner)) invalid();
    const published = !!partial && await exists(target);
    const root = published ? target : stage;
    const previous = partial && await exists(catalog) ? await control(catalog) : undefined;
    const savedHash = previous?.sha256;
    if (previous && (previous.generation !== offer.generation || typeof savedHash !== 'string' || !digestPattern.test(savedHash))) invalid();
    let catalogHash = typeof savedHash === 'string' ? savedHash : undefined;
    let pendingLogins = previous?.pendingLogins;
    const saved = await checkTree(root, entries, catalogHash);
    if (published && (saved.size !== entries.length + 1 || !catalogHash)) invalid();
    const wanted = Buffer.from(entries.map(entry => entry.sha256 && !saved.has(entry.name) ? 1 : 0));
    lease.assertHeld();
    const draft = sql ? path.join(output, '.catalog-' + sql) : undefined;
    if (owner && !catalogHash) {
      // Reclaim interrupted bytes before measuring the remaining requirement.
      // Neither a review nor a different generation may remove these files.
      if (sql) await recoverReceivedSqlite(part, sql);
      for (const file of [part, draft]) if (file && await exists(file)) {
        await regular(file);
        await rm(file);
      }
    }
    // Files are allocated separately. A collection of tiny sidecars can
    // exhaust a volume even when the wire stream fits. Count only missing
    // members and receipts. SQLite indexes and journals can still grow.
    const { available, block } = await space(reviewed.parent);
    const allocation = (bytes: number) => (BigInt(bytes) + block - 1n) / block * block;
    const records = (owner ? 0n : block) + (catalogHash ? 0n : block + allocation(offer.databaseBytes));
    const needed = entries.reduce((sum, entry, index) => sum + (wanted[index] ? allocation(entry.bytes) : 0n), records);
    if (needed >= available) {
      // This is the manifest reply. Bind the refusal to the reviewed transfer
      // before asking for any private file or database content.
      await line(out, { generation: offer.generation, problem: 'space' });
      throw new InstanceTransferError('receiver-space');
    }
    lease.assertHeld();
    if (!owner) {
      await mkdir(output, { mode: 0o700 });
      const info = await lstat(output, { bigint: true });
      owner = { generation: offer.generation, sql, root: [info.dev, info.ino].join('/') };
      await writeFile(state, JSON.stringify({ ...owner, destination: reviewed.identity }), { flag: 'wx', mode: 0o600, flush: true });
    }
    if (catalogHash && !saved.has(mainCatalog)) {
      // The process may have stopped between saving the verified database
      // receipt and renaming the file. Only that exact database can resume.
      await regular(part);
      if (saved.size !== entries.length || await fileHash(part) !== catalogHash) invalid();
      await rename(part, path.join(root, mainCatalog));
    } else if (await exists(part)) invalid();
    if (!await exists(root)) await mkdir(root, { mode: 0o700 });
    for (const entry of entries) if (!entry.sha256 && !saved.has(entry.name))
      await mkdir(path.join(root, entry.name), { mode: 0o700 });
    await line(out, { generation: offer.generation, database: !catalogHash });
    await send(out, wanted);
    for (const [i, entry] of entries.entries()) {
      if (!wanted[i]) continue;
      const file = path.join(root, entry.name);
      await directory(path.dirname(file));
      await receiveFile(input, entry, part, file);
    }
    if (!catalogHash) {
      const db = await receiveJellyfinDatabase(input.read(offer.databaseBytes), part, serverId, { stagingId: sql });
      if (db.streamSha256 !== offer.streamSha256 || db.tables.length !== nativeModel.tables.length) invalid();
      catalogHash = await fileHash(part);
      pendingLogins = db.pendingLogins;
      await writeFile(draft ?? catalog, JSON.stringify({ generation: offer.generation, sha256: catalogHash, pendingLogins }),
        { flag: 'wx', mode: 0o600, flush: true });
      if (draft) {
        if (await exists(catalog)) invalid();
        await rename(draft, catalog);
      }
      await rename(part, path.join(root, mainCatalog));
    }
    if ((await input.record()).seal !== offer.generation || !await input.eof() ||
      typeof pendingLogins !== 'number' || !Number.isSafeInteger(pendingLogins) || pendingLogins < 0) invalid();
    await checkTree(root, entries, catalogHash, true);
    await assertInstance(root, greeting, reviewed.folders);
    if ((await destination(settings)).identity !== reviewed.identity ||
      hash(await ownership(output, reviewed.identity)) !== hash(owner)) invalid();
    if (!published) {
      for (const entry of [...entries].reverse()) {
        const file = path.join(root, entry.name);
        const current = await lstat(file, { bigint: true });
        if (current.isSymbolicLink()) invalid();
        await setMetadataTimes(file, current.atimeNs, entry.mtimeUs);
        await chmod(file, entry.mode);
      }
      lease.assertHeld();
      if (await exists(target)) invalid();
      await rename(stage, target);
    }
    return { verified: true, serverId, output, generation: offer.generation, streamSha256: offer.streamSha256,
      tables: nativeModel.tables.length, pendingLogins };
  } finally { await lease.release(); }
}
