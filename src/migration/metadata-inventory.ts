import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { directory, exists } from './emby/files.js';
import { exchangeMetadataRoot, metadataDirectory } from './emby/assets.js';
import type { ExchangeEndpoint } from './emby/exchange-contracts.js';

// Only known extensions may enter an unclaimed server's review. Arbitrary
// suffixes, file names and paths stay private, including on an empty library.
const formats = new Set(['JPG', 'JPEG', 'PNG', 'WEBP', 'GIF', 'BMP', 'TIF', 'TIFF', 'AVIF', 'HEIC', 'NFO', 'XML',
  'BIF', 'TRICKPLAY', 'LRC', 'SRT', 'VTT', 'SSA', 'ASS', 'SUB', 'IDX', 'SUP']);
export class ChangedExchangeInput extends Error {}
export type ObserveInput = (kind: 'metadata' | 'catalog' | 'journal', state: BigIntStats, root: string) => void;

function stamp(state: BigIntStats) {
  return [state.dev, state.ino, state.size, state.mtimeNs, state.ctimeNs].join('/');
}

// Review the directory that the database actually refers to. File contents
// are verified during capture. Review and activation need only detect changes,
// without making a second copy or reading every byte of a large artwork tree.
export async function inspectMetadata(root: string, optional = false, observe?: ObserveInput) {
  if (!path.isAbsolute(root)) throw new Error('An absolute metadata directory is required.');
  const metadataFormats: Record<string, number> = {};
  if (optional && !await exists(root)) return { revision: 'absent', metadataFiles: 0, metadataBytes: '0', metadataFormats };
  const resolved = await directory(root);
  const digest = createHash('sha256');
  let bytes = 0n, metadataFiles = 0;
  const stat = (file: string) => lstat(file, { bigint: true });
  async function visit(folder: string, expected: BigIntStats) {
    if (!expected.isDirectory() || expected.isSymbolicLink()) throw new Error('Invalid metadata directory.');
    const names = (await readdir(folder)).sort();
    for (let index = 0; index < names.length; index += 24) {
      const entries = await Promise.all(names.slice(index, index + 24).map(async name => {
        const file = path.join(folder, name);
        return { file, state: await stat(file) };
      }));
      for (const { file, state } of entries) {
        if (state.isDirectory()) await visit(file, state);
        else if (state.isFile()) {
          observe?.('metadata', state, resolved);
          bytes += state.size;
          metadataFiles++;
          const suffix = path.extname(file).slice(1).toUpperCase();
          const format = formats.has(suffix) ? suffix : 'other';
          metadataFormats[format] = (metadataFormats[format] ?? 0) + 1;
          digest.update(JSON.stringify(['file', path.relative(resolved, file), stamp(state)]));
        } else throw new Error('Metadata contains a symbolic link or special file.');
      }
    }
    if (stamp(await stat(folder)) !== stamp(expected)) throw new ChangedExchangeInput('Metadata changed during review.');
    digest.update(JSON.stringify(['directory', path.relative(resolved, folder), stamp(expected)]));
  }
  await visit(resolved, await stat(resolved));
  return { revision: digest.digest('hex'), metadataFiles, metadataBytes: bytes.toString(), metadataFormats };
}

// The database and a detached artwork volume may be copied at different
// times. Pin the stopped catalogs, their recovery files and the configuration
// which selects the artwork directory until the conversion is sealed.
export async function inspectExchangeInput(root: string, type: ExchangeEndpoint, override?: string, postgres = false,
  observe?: ObserveInput) {
  const databases = type === 'emby' ? ['data/library.db', 'data/users.db'] : postgres ? [] : ['data/data/jellyfin.db'];
  const members = [...databases.flatMap(file => [file, file + '-wal', file + '-journal']),
    'config/system.xml', 'config/network.xml', 'device.txt', type === 'emby' ? 'data/device.txt' : 'data/data/device.txt'];
  const identities = async (record?: ObserveInput) => (await Promise.all(members.map(async name => {
    const file = path.join(root, name);
    if (!databases.includes(name) && !await exists(file)) return null;
    const state = await lstat(file, { bigint: true });
    if (!state.isFile()) throw new Error('Expected an ordinary exchange input file.');
    if (type === 'emby' && name.endsWith('-wal') && state.size === 0n) return null;
    return state;
  }))).map((state, index) => {
    if (!state) return null;
    const name = members[index];
    if (databases.includes(name)) record?.('catalog', state, root);
    else if (name.endsWith('-wal') || name.endsWith('-journal')) record?.('journal', state, root);
    return { stamp: stamp(state), bytes: databases.includes(name) ? state.size.toString() : '0' };
  });
  const before = await identities(observe);
  const metadata = await exchangeMetadataRoot(root, type, override);
  const { revision: artwork, ...size } = await inspectMetadata(metadata, !override && metadata === metadataDirectory(root, type), observe);
  if (JSON.stringify(before) !== JSON.stringify(await identities())) throw new ChangedExchangeInput('The stopped catalog changed during review.');
  const revision = createHash('sha256').update(JSON.stringify([before, metadata, artwork])).digest('hex');
  const databaseBytes = databases.length ? before.reduce((sum, file) => sum + BigInt(file?.bytes ?? 0), 0n).toString() : undefined;
  return { metadata, revision, databaseBytes, ...size };
}
