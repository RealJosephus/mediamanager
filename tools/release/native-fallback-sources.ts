import { observationVariants } from '../../tests/helpers/observation-variants.ts';

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { json, sourceArchiveMembers } from './materials.ts';

const gitIdentity = (kind: string, bytes: Buffer<ArrayBuffer>) => createHash('sha1').update(`${kind} ${bytes.length}\0`).update(bytes).digest('hex');

export async function nativeFallbackSourceMaterials(root: string, files: Array<{ path: string; kind: string; target: string; } | { bytes: number; sha256: string; path: string; }>) {
  const directory = 'tools/release/source-materials', entries = new Map(files.map((file) => [file.path, file] as const));
  const read = async (pin: { path: string; bytes: unknown; sha256: unknown }) => {
    const file = entries.get(path.posix.join(directory, pin.path));
    if (!file || observationVariants(file).kind || observationVariants(file).bytes !== pin.bytes || observationVariants(file).sha256 !== pin.sha256) {
      throw new Error('Native fallback material is missing or changed: ' + pin.path);
    }
    return await readFile(path.join(root, directory, pin.path));
  };
  const offer = await json(path.join(root, directory, 'source-offer.json'));
  const catalog = JSON.parse((await read(offer.nativeFullSources)).toString('utf8')), selected = new Set<string>();
  const recipes = JSON.parse((await read(offer.recipeFragments)).toString('utf8'));
  const recipe = recipes.sources.find((source: { id: unknown }) => source.id === catalog.recipe.sourceId);
  const buildFile = recipe.files.find((file: { upstreamPath: unknown }) => file.upstreamPath === catalog.recipe.buildFile);
  const build = (await read(buildFile)).toString('utf8');
  for (const match of build.matchAll(/--force-fallback-for=([A-Za-z0-9_,+-]+)/gu)) {
    const library = [...build.slice(0, match.index).matchAll(/^cd \$\{DEPS\}\/([A-Za-z0-9_-]+)\r?$/gmu)].at(-1)?.[1];
    if (!catalog.sources.some((source: { name: unknown }) => source.name === library)) throw new Error('Selected native fallback library source is missing.');
    for (const name of match[1].split(',')) selected.add(library + '/' + name);
  }
  if (!Array.isArray(catalog.fallbacks) || catalog.fallbacks.length !== selected.size) throw new Error('Selected native fallback source set is incomplete.');
  const supplied = new Set<string>();
  for (const source of catalog.fallbacks) {
    const key = source.library + '/' + source.name;
    if (!selected.has(key) || supplied.has(key)) throw new Error('Native fallback differs from its actual recipe selection: ' + key);
    supplied.add(key);
    const library = catalog.sources.find((library: { name: unknown }) => library.name === source.library);
    const libraryMembers = JSON.parse((await read(library.members)).toString('utf8')), wrap = await read(source.wrap);
    const original = libraryMembers.find((member: { path: string }) => member.path === library.root + 'subprojects/' + source.name + '.wrap');
    if (original?.kind !== 'file' || original.path !== source.wrap.member || original.bytes !== wrap.length
      || original.sha256 !== createHash('sha256').update(wrap).digest('hex')) {
      throw new Error('Native fallback wrap differs from its original library archive.');
    }
    const fields = new Map(wrap.toString('utf8').split(/\r?\n/u).flatMap((line): [string, string][] => {
      const equals = line.indexOf('='); return equals < 0 ? [] : [[line.slice(0, equals).trim(), line.slice(equals + 1).trim()]];
    }));
    if (!wrap.toString('utf8').startsWith('[wrap-git]\n') || fields.get('url') !== source.repository + '.git'
      || fields.get('directory') !== source.name || fields.get('revision') !== source.candidate.commit
      || !/^[a-f0-9]{40}$/u.test(source.candidate.commit)) {
      throw new Error('Native fallback source differs from its original pinned revision.');
    }
    const api = new URL(source.repository).origin + '/api/v4/projects/'
      + encodeURIComponent(new URL(source.repository).pathname.slice(1));
    const commit = await read(source.commitObject), receipt = JSON.parse((await read(source.commitReceipt)).toString('utf8'));
    if (gitIdentity('commit', commit) !== source.candidate.commit
      || !commit.toString('utf8').startsWith('tree ' + source.candidate.tree + '\n')
      || receipt.id !== source.candidate.commit || receipt.web_url !== `${source.repository}/-/commit/${source.candidate.commit}`
      || source.commitReceipt.url !== `${api}/repository/commits/${source.candidate.commit}`
      || source.treeReceipt.url !== `${api}/repository/tree?ref=${source.candidate.commit}&recursive=true&per_page=100`) {
      throw new Error('Native fallback original Git source identity changed.');
    }
    const tree = JSON.parse((await read(source.treeReceipt)).toString('utf8')), byPath = new Map(tree.map((member: { path: unknown }) => [member.path, member] as const));
    if (byPath.size !== tree.length || tree.some((member: { name: string; path: string; type: string; mode: string }) => member.name !== path.posix.basename(member.path)
      || member.path.startsWith('/') || member.path.split('/').some((part) => !part || part === '.' || part === '..')
      || (member.type === 'tree' ? member.mode !== '040000' : member.type !== 'blob' || !['100644', '100755'].includes(member.mode)))) {
      throw new Error('Native fallback original Git tree is unsupported.');
    }
    for (const [prefix, expected] of [['', source.candidate.tree], ...tree.filter((member: { type: string }) => member.type === 'tree').map((member: { path: unknown; id: unknown }) => [member.path, member.id] as const)]) {
      const children = tree.filter((member: { path: string }) => path.posix.dirname(member.path) === (prefix || '.'));
      const name = (member: { name: unknown; type: string }) => Buffer.from(member.name + (member.type === 'tree' ? '/' : ''));
      const bytes = Buffer.concat(children.toSorted((a: { name: unknown; type: string; }, b: { name: unknown; type: string; }) => Buffer.compare(name(a), name(b))).map((member: { mode: string; name: unknown; id: string }) => Buffer.concat([
        Buffer.from(member.mode.replace(/^0+/u, '') + ' ' + member.name + '\0'), Buffer.from(member.id, 'hex'),
      ])));
      if (gitIdentity('tree', bytes) !== expected) throw new Error('Native fallback original Git tree identity changed.');
    }
    if (source.root !== source.name + '-' + source.candidate.commit + '/'
      || source.archive.url !== `${source.repository}/-/archive/${source.candidate.commit}/${source.name}-${source.candidate.commit}.tar.gz`) {
      throw new Error('Native fallback archive differs from its original repository.');
    }
    const members = sourceArchiveMembers(await read(source.archive), JSON.parse((await read(source.members)).toString('utf8')));
    if (members.size !== tree.filter((member: { type: string }) => member.type === 'blob').length) throw new Error('Complete native fallback source is incomplete.');
    for (const [member, bytes] of members) {
      const original = byPath.get(member.slice(source.root.length));
      if (!member.startsWith(source.root) || (original as { type: unknown })?.type !== 'blob' || gitIdentity('blob', bytes) !== (original as { id: unknown }).id) {
        throw new Error('Native fallback archive differs from its original Git blob: ' + member);
      }
    }
    const namedNotices = [...members.keys()].filter(member => /(?:^|\/)LICENSES\//iu.test(member)
      || /(?:^|[._-])(?:licen[cs]e|copying|notices?|copyright|authors|patents)(?:[._-]|$)/iu.test(path.posix.basename(member)));
    if (!isDeepStrictEqual(source.notices.map((notice: { member: unknown }) => notice.member).toSorted(), namedNotices.toSorted())) {
      throw new Error('Native fallback original notice set is incomplete.');
    }
    for (const notice of source.notices) {
      if (!members.get(notice.member)?.equals(await read(notice))) throw new Error('Native fallback original notice differs from its archive member.');
    }
  }
}
