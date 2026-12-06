
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { json } from './materials.ts';
import { streamSourceArchive } from './source-archive-stream.ts';

const gitIdentity = (kind: string, bytes: Buffer<ArrayBuffer>) => createHash('sha1').update(`${kind} ${bytes.length}\0`).update(bytes).digest('hex');
const namedNotice = (name: string) => /(?:^|\/)LICENSES\//iu.test(name)
  || /(?:^|[._-])(?:licen[cs]e|copying|notices?|copyright|authors|patents)(?:[._-]|$)/iu.test(path.posix.basename(name));

export async function skiaSourceMaterials(root: string, files: Parameters<typeof import('./materials.ts').sourceMaterials>[1]) {
  const directory = 'tools/release/source-materials', entries = new Map(files.map((file) => [file.path, file] as const));
  const read = async (pin: { path: string; bytes: unknown; sha256: unknown }) => {
    const file = entries.get(path.posix.join(directory, pin.path));
    if (!file || file.kind || file.bytes !== pin.bytes || file.sha256 !== pin.sha256) {
      throw new Error('Skia source material is missing or changed: ' + pin.path);
    }
    return await readFile(path.join(root, directory, pin.path));
  };
  const offer = await json(path.join(root, directory, 'source-offer.json'));
  const catalog = JSON.parse((await read(offer.skiaSources)).toString('utf8')), native = JSON.parse((await read(offer.nativePackages)).toString('utf8'));
  const source = catalog.source, declared = native.relatedSources.find((source: { id: unknown }) => source.id === catalog.canvas.gitlink);
  if (catalog.canvas.catalog !== offer.nativePackages.path || catalog.canvas.repository !== native.canvas.repository
    || catalog.canvas.commit !== native.canvas.candidate.commit || declared?.repository !== source.repository
    || !isDeepStrictEqual(declared?.candidate, source.candidate)
    || native.canvas.gitlinks.find((link: { path: unknown }) => link.path === catalog.canvas.gitlink)?.commit !== source.candidate.commit) {
    throw new Error('Skia source differs from the actual Canvas Git source and declared gitlink.');
  }
  const commit = JSON.parse((await read(declared.commitReceipt)).toString('utf8'));
  const api = 'https://api.github.com/repos/' + source.repository;
  if (commit.sha !== source.candidate.commit || commit.tree.sha !== source.candidate.tree
    || commit.url !== `${api}/git/commits/${source.candidate.commit}` || source.tree.url !== `${api}/git/trees/${source.candidate.tree}?recursive=1`
    || source.root !== 'skia-' + source.candidate.commit + '/'
    || source.archive.url !== `https://codeload.github.com/${source.repository}/tar.gz/${source.candidate.commit}`) {
    throw new Error('Complete Skia source differs from its original Git repository.');
  }
  const tree = JSON.parse((await read(source.tree)).toString('utf8')), byPath = new Map(tree.tree.map((member: { path: unknown }) => [member.path, member] as const));
  if (tree.truncated || tree.sha !== source.candidate.tree || tree.url !== `${api}/git/trees/${source.candidate.tree}`
    || byPath.size !== tree.tree.length || tree.tree.some((member: { path: string; type: string; mode: string }) => member.path.startsWith('/')
      || member.path.split('/').some((part) => !part || part === '.' || part === '..')
      || (member.type === 'tree' ? member.mode !== '040000' : member.type !== 'blob' || !['100644', '100755', '120000'].includes(member.mode)))) {
    throw new Error('Original Skia recursive Git tree is incomplete or unsupported.');
  }
  const children = new Map();
  for (const member of tree.tree) {
    const parent = path.posix.dirname(member.path);
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(member);
  }
  for (const [prefix, expected] of [['.', source.candidate.tree], ...tree.tree.filter((member: { type: string }) => member.type === 'tree').map((member: { path: unknown; sha: unknown }) => [member.path, member.sha] as const)]) {
    const name = (member: { path: string; type: string }) => Buffer.from(path.posix.basename(member.path) + (member.type === 'tree' ? '/' : ''));
    const bytes = Buffer.concat((children.get(prefix) ?? []).toSorted((a: { path: string; type: string; }, b: { path: string; type: string; }) => Buffer.compare(name(a), name(b))).map((member: { mode: string; path: string; sha: string }) => Buffer.concat([
      Buffer.from(member.mode.replace(/^0+/u, '') + ' ' + path.posix.basename(member.path) + '\0'), Buffer.from(member.sha, 'hex'),
    ])));
    if (gitIdentity('tree', bytes) !== expected) throw new Error('Original Skia recursive Git tree identity changed.');
  }
  const members = JSON.parse((await read(source.members)).toString('utf8')), supplied = new Set();
  if (members.length !== tree.tree.length + 1) throw new Error('Complete Skia source archive membership is incomplete.');
  for (const member of members) {
    if (supplied.has(member.path)) throw new Error('Complete Skia source archive member is duplicated.');
    supplied.add(member.path);
    if (member.path === source.root.slice(0, -1) && member.kind === 'directory') continue;
    const original = byPath.get(member.path.slice(source.root.length));
    const kind = (original as { type: unknown })?.type === 'tree' ? 'directory' : (original as { mode: unknown })?.mode === '120000' ? 'symlink' : (original as { type: unknown })?.type === 'blob' ? 'file' : undefined;
    // Git tracks executability; the archive reader checks the complete original TAR permissions.
    if (!member.path.startsWith(source.root) || !kind || member.kind !== kind
      || kind === 'file' && (member.bytes !== (original as { size: unknown }).size || member.gitBlob !== (original as { sha: unknown }).sha || Boolean(member.mode & 0o111) !== ((original as { mode: unknown }).mode === '100755'))
      || kind === 'symlink' && (member.bytes !== 0 || member.gitBlob !== (original as { sha: unknown }).sha || gitIdentity('blob', Buffer.from(member.target)) !== (original as { sha: unknown }).sha)) {
      throw new Error('Skia source archive member differs from its original Git tree: ' + member.path);
    }
  }
  const notices = members.filter((member: { kind: string; path: string }) => member.kind === 'file' && namedNotice(member.path)).map((member: { path: unknown }) => member.path);
  if (!isDeepStrictEqual(catalog.source.notices.map((notice: { member: unknown }) => notice.member).toSorted(), notices.toSorted())) {
    throw new Error('Complete Skia original notice set is incomplete.');
  }
  await read(catalog.instructions);
  // The regular reader retains only the explicitly supplied small notices/build sources.
  const selected = [...new Set([...source.notices, ...source.buildFiles].map(file => file.member))];
  const archiveFile = entries.get(path.posix.join(directory, source.archive.path));
  if (!archiveFile || archiveFile.kind || archiveFile.bytes !== source.archive.bytes || archiveFile.sha256 !== source.archive.sha256) {
    throw new Error('Complete original Skia source archive is missing or changed.');
  }
  const originals = await streamSourceArchive(path.join(root, directory, source.archive.path), members, selected, source.candidate.commit);
  for (const file of [...source.notices, ...source.buildFiles]) {
    if (!originals.get(file.member)?.equals(await read(file))) throw new Error('Separately supplied Skia source differs from its original archive member: ' + file.member);
  }
  return { path: path.posix.join(directory, offer.skiaSources.path), limitations: catalog.limitations };
}
