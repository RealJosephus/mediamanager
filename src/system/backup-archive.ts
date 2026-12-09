import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw, inflateRawSync } from 'node:zlib';
import yazl from 'yazl';
import { failureProperty } from '../core/operation-failure.js';
import { DEFAULT_MAX_ZIP_ENTRIES, readArchiveBytes, readZipDirectory, zipEntryDataRange } from '../storage/zip-directory.js';
import type { StorageBytes } from '../storage/contracts.js';
import type { ExactInteger } from '../storage/range.js';
import type { ZipArchiveEntry } from '../storage/zip-directory.js';

export const backupFormat = 'MediaManager.PostgreSQL.1';
export const maxBackupEntries = DEFAULT_MAX_ZIP_ENTRIES;
const maxDescriptorSize = 64 * 1024 * 1024;
const optionNames = ['Database', 'Metadata', 'Subtitles', 'Trickplay'] as const;

export type BackupOptions = Record<typeof optionNames[number], boolean>;

export interface BackupManifest {
  DateCreated: unknown;
  ServerVersion: string;
  BackupEngineVersion: string;
  Options: BackupOptions;
}

export interface BackupFileAttributes {
  mode?: number;
  mtimeMs?: number;
  modified?: string;
  storageBinding?: string | null;
}

export interface BackupFile extends BackupFileAttributes {
  key: string;
  size: number;
  sha256: string;
}

export type SaveBackupPayload = (key: string, stream: StorageBytes, attributes?: BackupFileAttributes) => Promise<number>;

export interface BackupArchive {
  directory: ReadonlyMap<string, ZipArchiveEntry>;
  json(key: string, max?: number, expected?: Pick<BackupFile, 'size' | 'sha256'>): unknown;
  stream(entry: ZipArchiveEntry): Readable;
}

export async function withBackupArchive<Result>(filename: string, operation: (archive: BackupArchive) => Result): Promise<Awaited<Result>> {
  if (!(await fs.lstat(filename)).isFile()) throw new Error('A regular backup archive is required.');
  const file = await fs.open(filename, 'r');
  try {
    const { size } = await file.stat();
    const { entries } = readZipDirectory(file.fd, size);
    const directory = new Map(entries.map(entry => [entry.key, entry]));
    if (directory.size !== entries.length) throw new Error('A backup archive has duplicate entries.');
    function range(entry: ZipArchiveEntry | undefined) {
      if (!entry || entry.isDirectory || entry.flags & 1 || ![0, 8].includes(entry.method)) throw new Error('Unsupported ZIP entry.');
      return { entry, ...zipEntryDataRange(file.fd, entry, size) };
    }
    function json(key: string, max = maxDescriptorSize, expected?: Pick<BackupFile, 'size' | 'sha256'>): unknown {
      const { entry, start } = range(directory.get(key));
      if (entry.size > max || entry.compressedSize > max) throw new Error('Backup descriptor is too large.');
      const bytes = readArchiveBytes(file.fd, start, entry.compressedSize, size);
      const body = entry.method === 8 ? inflateRawSync(bytes, { maxOutputLength: max }) : bytes;
      if (body.length !== entry.size) throw new Error('Incomplete backup descriptor.');
      if (expected && (expected.size !== body.length || expected.sha256 !== createHash('sha256').update(body).digest('hex'))) {
        throw new Error('Backup payload integrity check failed.');
      }
      return JSON.parse(body.toString('utf8'));
    }
    function stream(entry: ZipArchiveEntry) {
      const { start, end } = range(entry);
      async function* compressed() {
        for (let offset = start; offset <= end;) {
          const chunk = Buffer.allocUnsafe(Math.min(65536, end - offset + 1));
          const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
          if (!bytesRead) throw new Error('Incomplete backup payload.');
          offset += bytesRead;
          yield chunk.subarray(0, bytesRead);
        }
      }
      const source = Readable.from(compressed());
      return entry.method === 8 ? source.compose(createInflateRaw()) : source;
    }
    return await operation({ directory, json, stream });
  } finally { await file.close(); }
}

function validBackupOptions(value: unknown): value is BackupOptions {
  return Boolean(value) && optionNames.every(key => typeof failureProperty(value, key) === 'boolean');
}

export function publicManifest(filename: string, value: unknown): BackupManifest & { Path: string } {
  const DateCreated = failureProperty(value, 'DateCreated'), ServerVersion = failureProperty(value, 'ServerVersion');
  const BackupEngineVersion = failureProperty(value, 'BackupEngineVersion'), Options = failureProperty(value, 'Options');
  if (!Number.isFinite(Date.parse(String(DateCreated))) || typeof ServerVersion !== 'string'
    || typeof BackupEngineVersion !== 'string' || !validBackupOptions(Options)) {
    throw new Error('Invalid backup manifest.');
  }
  return { Path: filename, DateCreated, ServerVersion, BackupEngineVersion, Options };
}

export async function copyAndHash(input: StorageBytes, destination: string | null | undefined, limit: ExactInteger, { flush = false } = {}) {
  const hash = createHash('sha256');
  const maximum = typeof limit === 'string' ? Number(limit) : limit;
  let size = 0;
  async function* checked() {
    for await (const chunk of input) {
      size += chunk.length;
      if (size > maximum) throw new Error('Backup payload exceeds its declared size.');
      hash.update(chunk);
      yield chunk;
    }
  }
  if (destination) await pipeline(checked(), createWriteStream(destination, { flags: 'wx', mode: 0o600, flush }));
  else for await (const _ of checked()) { /* consume for validation */ }
  return { size, sha256: hash.digest('hex') };
}

export const payloadPath = (stage: string, index: number) => path.join(stage, String(index));

export async function writeBackupArchive(filename: string, stage: string, manifest: BackupManifest,
  descriptor: { format: string; serverId?: string; metadataPath?: string | null },
  capture: (save: SaveBackupPayload) => unknown, { maxEntries = maxBackupEntries } = {}) {
  const files: BackupFile[] = [];
  await capture(async (key, stream, attributes) => {
    if (files.length + 3 > maxEntries) throw new Error('Backup exceeds the maximum supported ZIP entry count.');
    const digest = await copyAndHash(stream, payloadPath(stage, files.length), Number.MAX_SAFE_INTEGER);
    files.push({ key, ...digest, ...attributes });
    return digest.size;
  });
  if (files.length + 2 > maxEntries) throw new Error('Backup exceeds the maximum supported ZIP entry count.');
  const index = Buffer.from(JSON.stringify({ ...descriptor, files }));
  if (index.length > maxDescriptorSize) throw new Error('Backup inventory is too large.');
  const zip = new yazl.ZipFile();
  const output = zip.outputStream;
  if (!(output instanceof Readable)) throw new TypeError('Backup ZIP output is not a readable stream.');
  zip.on('error', (error: Error) => output.destroy(error));
  for (const [i, file] of files.entries()) zip.addFile(payloadPath(stage, i), file.key);
  zip.addBuffer(index, 'mediamanager.json');
  zip.addBuffer(Buffer.from(JSON.stringify(manifest)), 'manifest.json');
  const saved = pipeline(output, createWriteStream(filename, { flags: 'wx', mode: 0o600 }));
  zip.end();
  await saved;
  await withBackupArchive(filename, archive => {
    if (archive.directory.size !== files.length + 2) throw new Error('Created backup archive directory count mismatch.');
    publicManifest(filename, archive.json('manifest.json'));
    const writtenFiles = failureProperty(archive.json('mediamanager.json'), 'files');
    if (!Array.isArray(writtenFiles) || writtenFiles.length !== files.length) {
      throw new Error('Created backup archive inventory verification failed.');
    }
  });
}

function assertArchiveEntryCount(archive: BackupArchive, files: readonly BackupFile[]) {
  if (archive.directory.size !== files.length + 2) throw new Error('Backup inventory does not match the ZIP directory.');
}

function backupArchiveEntry(archive: BackupArchive, file: BackupFile) {
  const entry = archive.directory.get(file.key);
  if (!entry || entry.size !== file.size) throw new Error('Backup payload is missing or has changed size.');
  return entry;
}

export function validateBackupArchiveDirectory(archive: BackupArchive, files: readonly BackupFile[]) {
  assertArchiveEntryCount(archive, files);
  for (const file of files) backupArchiveEntry(archive, file);
}

export async function stageBackupArchive(archive: BackupArchive, stage: string, files: readonly BackupFile[]) {
  assertArchiveEntryCount(archive, files);
  for (const [i, file] of files.entries()) {
    const entry = backupArchiveEntry(archive, file);
    await verifyPayload(archive.stream(entry), file, payloadPath(stage, i));
  }
}

async function verifyPayload(stream: StorageBytes, file: Pick<BackupFile, 'size' | 'sha256'>, destination?: string) {
  const { size, sha256 } = await copyAndHash(stream, destination, file.size);
  if (size !== file.size || sha256 !== file.sha256) throw new Error('Backup payload integrity check failed.');
}

export function verifyStagedPayload(filename: string, file: Pick<BackupFile, 'size' | 'sha256'>) {
  return verifyPayload(createReadStream(filename), file);
}
