import type { NativeItemEntity } from '../../src/library/native-item-entity.js';
import type { completeColumns } from './directory-persistence-fixture.ts';
import type { ResolverBatchContext, ResolverCandidateContext, ResolverCandidate, ResolverDirectorySnapshot, ResolverPeekOptions } from '../../src/library/directory-resolver-contracts.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { filterResolutionCandidates } from '../../src/library/resolution-ignore.js';
import { DirectoryItemResolverPipeline, folderNativeType } from '../../src/library/directory-item-resolver.js';
import { createVideoFileResolver } from '../../src/library/video-file-resolver.js';
import { createResolvedItemEntity } from '../../src/library/resolved-item-entity.js';
import { dateText } from '../../src/library/records.js';
import { ensureFixtureDirectory } from './ignore-file-fixture.ts';
import { projectItem, projectDiscovery } from './video-discovery-fixture.ts';
import { fixturePathStyle, projectStatePath } from './fixture-state-path.ts';

export async function resolveDirectoryVideo(value: Awaited<ReturnType<typeof import('./video-discovery-fixture.ts').discoveryFixture>>, sample: { parentLocked?: boolean; directories: unknown[]; entries?: string[]; collectionType: string; aggregateParent?: unknown; useResolveTime?: boolean }) {
  const { fixture, loaded, calls } = value;
  if (sample.parentLocked) {
    await fixture.database.update('BaseItems', { Id: loaded.parent!.Id }, { IsLocked: true });
    loaded.parent!.IsLocked = true;
  }
  for (const name of sample.directories) await ensureFixtureDirectory(fixture, '/discovery-write/discovery/' + name);
  const normalize = (value: string) => projectStatePath(value, fixture.stateRoot), cache = new Map<string, Promise<ResolverDirectorySnapshot>>();
  const coreOptions = { ignoreRule: fixture.ignoreRule, parent: loaded.parent, applicationRootPath: path.join(fixture.stateRoot, 'root') };
  const snapshot = async (candidate: { accessPath: string; identityPath: string }) => {
    if (!cache.has(candidate.accessPath)) cache.set(candidate.accessPath, (async () => {
      const listing = await fixture.vfs.list(candidate.accessPath);
      return { listing, candidates: listing.entries.map((entry) => ({ identityPath: path.join(candidate.identityPath, entry.name),
        accessPath: path.posix.join(candidate.accessPath, entry.name), entry })) };
    })());
    return cache.get(candidate.accessPath)!;
  };
  const peekDirectory = async (candidate: { accessPath: string; identityPath: string; }, options?: ResolverPeekOptions) => {
    const raw = await snapshot(candidate);
    return options?.forExtras ? raw : { ...raw, candidates: await filterResolutionCandidates(raw.candidates, coreOptions) };
  };
  const getExtraCandidates = async (candidate?: ResolverCandidate | null) => {
    let raw: Awaited<ReturnType<typeof snapshot>>;
    if (candidate) raw = await snapshot(candidate);
    else {
      const accessPath = fixture.identityMap.resolve({ identityPath: loaded.parent!.Path, style: fixturePathStyle });
      const listing = await fixture.vfs.list(accessPath), byPath = new Map(candidates.map(value => [value.identityPath, value] as const));
      raw = { listing, candidates: listing.entries.map((entry) => {
        const identityPath = path.join(loaded.parent!.Path!, entry.name);
        return byPath.get(identityPath) ?? { identityPath, accessPath: path.posix.join(accessPath, entry.name), entry };
      }) };
    }
    const filtered = [] as ResolverCandidate[];
    for (const value of raw.candidates) if (!await fixture.ignoreRule.shouldIgnore(value.identityPath, { isDirectory: value.entry.kind === 'directory' })) filtered.push(value);
    return { ...raw, candidates: filtered };
  };
  const candidates: Array<{ identityPath: string; accessPath: string; entry: import('../../src/storage/contracts.js').StorageDirectoryEntry }> = [];
  for (const name of sample.entries!) {
    const accessPath = '/discovery-write/discovery/' + name;
    candidates.push({ identityPath: path.join(fixture.stateRoot, 'media', name), accessPath, entry: await fixture.vfs.stat(accessPath) });
  }
  const video = createVideoFileResolver(), resolver = { ...video,
    async resolveMultiple(context: ResolverBatchContext) {
      calls.push({ action: 'multi', files: context.available.map(candidate => normalize(candidate.identityPath)), collectionType: sample.collectionType });
      return video.resolveMultiple(context);
    },
    async resolveDirectory(context: ResolverCandidateContext) {
      calls.push({ action: 'resolve', path: normalize(context.candidate.identityPath) });
      return video.resolveDirectory(context);
    }
  };
  const folder = { id: 'native-folder-dispatch', priority: 1000, nativeTypes: { [folderNativeType]: { isFolder: true } },
    resolveDirectory({ candidate }: { candidate: { identityPath: string } }) { calls.push({ action: 'folder', path: normalize(candidate.identityPath) }); return null; } };
  const pipeline = new DirectoryItemResolverPipeline({ resolvers: [resolver, folder], programDataPath: fixture.stateRoot, configuration: fixture.configuration });
  const result = await pipeline.resolve({ parent: loaded.parent, root: { Id: sample.aggregateParent ? loaded.parent!.Id : '98c00000-0000-0000-0000-000000000099' },
    collectionContext: { collectionType: sample.collectionType }, candidates: await filterResolutionCandidates(candidates, coreOptions),
    peekDirectory, getExtraCandidates,
    resolveExtra: async ({ candidate }) => (await filterResolutionCandidates([candidate], { ...coreOptions, parent: null })).length !== 0 });
  return result.claims.map(claim => createResolvedItemEntity(claim, { parent: loaded.parent,
    metadataConfiguration: { UseFileCreationTimeForDateAdded: !sample.useResolveTime }, clock: () => fixture.now }));
}

export function projectDirectoryItem(item: NativeItemEntity, fixture: { stateRoot: string; now: unknown; }, sample: { mutation?: {}; useResolveTime?: unknown }) {
  const normalize = (value: undefined | null | string) => projectStatePath(value!, fixture.stateRoot);
  // An existing file mutated to a disc enum still has its original file date.
  // The existing-child oracle normalizes only actual fresh directory resolves.
  const directoryVideo = item.IsFolder === false && typeof item.VideoType === 'string' && ['Dvd', 'BluRay'].includes(item.VideoType)
    && !Object.hasOwn(sample.mutation ?? {}, 'VideoType');
  const dateCreated = item.IsFolder || directoryVideo || sample.useResolveTime ? '$UTC_RESOLVE' : dateText(item.DateCreated);
  if (dateCreated === '$UTC_RESOLVE') assert.equal(dateText(item.DateCreated), fixture.now, 'Resolve UTC must use the supplied candidate clock.');
  return { ...projectItem({ ...item, AdditionalParts: item.AdditionalParts ?? [] }, fixture.stateRoot),
    isFolder: item.IsFolder, mediaType: item.MediaType, providerIds: item.ProviderIds, video3DFormat: item.Video3DFormat ?? null,
    dateCreated, videoType: item.IsFolder ? null : item.VideoType,
    ...(sample.mutation ? { images: (item.ImageInfos ?? []).map((image) => ({ path: normalize(image.Path), type: image.Type,
      dateModified: dateText(image.DateModified), width: image.Width, height: image.Height, blurHash: image.BlurHash ?? null })) } : {}),
    parts: item.IsFolder ? null : (item.AdditionalParts as readonly (string | null)[]).map(normalize),
    alternates: item.IsFolder ? null : item.LocalAlternateVersions!.map(normalize) };
}

export async function projectDirectoryResolution(value: Awaited<ReturnType<typeof import('./video-discovery-fixture.ts').discoveryFixture>>, sample: { parentDirectory?: string | undefined; removeParentDirectory?: unknown; wrongType?: unknown; existingType?: unknown; dropExisting?: unknown; name?: string; mutation?: {}; useResolveTime?: unknown; }, resolved: readonly NativeItemEntity[], exception: null | { name: unknown; message: unknown; code: unknown; status: unknown; nativeException: unknown; stack: unknown; } = null) {
  const actual = await projectDiscovery(value.fixture, value.loaded, sample, { ...value, resolved: null, exception });
  const result = { ...actual, resolved: resolved.map(item => projectDirectoryItem(item, value.fixture, sample)) };
  return result as typeof result & {
    ancestors?: { itemId: string; parentItemId: string }[];
    providers?: { itemId: string; providerId: string; providerValue: string }[];
    columns?: Awaited<ReturnType<typeof completeColumns>>;
    createdLookup?: { id: string; item: ReturnType<typeof projectDirectoryItem> | null }[];
  };
}
