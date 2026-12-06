import { nativeFileName } from './native-path.js';
import { filterResolutionCandidates } from './resolution-ignore.js';
import { nativeItemDescriptor } from './native-item-entity.js';
import { joinPath } from '../storage/paths.js';
import { identityPathStyle } from '../storage/uri.js';
import { failureProperty } from '../core/operation-failure.js';
import type { StorageDirectoryEntry } from '../storage/contracts.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import type { DirectoryItemResolverPipeline } from './directory-item-resolver.js';
import type { ResolverCandidate } from './directory-resolver-contracts.js';
import type { DotIgnoreRule } from './dot-ignore-rule.js';

interface IntroPathResolverOptions {
  vfs: Pick<VirtualFileSystem, 'stat' | 'list'>;
  identityMap: Pick<IdentityAccessMap, 'resolve' | 'identityFor'>;
  ignoreRule: Pick<DotIgnoreRule, 'shouldIgnore'>;
  resolverPipeline: Pick<DirectoryItemResolverPipeline, 'resolvePath'>;
  applicationRootPath?: string | null;
}

/** Resolve an intro identity through the normal storage and single-item resolvers. */
export function createIntroPathResolver({ vfs, identityMap, ignoreRule, resolverPipeline, applicationRootPath }: IntroPathResolverOptions) {
  const candidate = async (identityPath: string): Promise<ResolverCandidate | null> => {
    const style = identityPathStyle(identityPath);
    const accessPath = identityMap.resolve({ identityPath, style });
    let entry: StorageDirectoryEntry;
    try { entry = await vfs.stat(accessPath); }
    catch (error) {
      if (error == null) throw new TypeError(`Cannot read properties of ${error} (reading 'code')`);
      const code = failureProperty(error, 'code');
      if (code !== 'not-found' && code !== 'ENOENT') throw error;
      return null;
    }
    return { identityPath, accessPath, entry: { ...entry, name: nativeFileName(identityPath, { windows: style === 'windows' }) } };
  };
  const classify = (accessRoot: string, entries: readonly StorageDirectoryEntry[]) => entries.map(entry => {
    const accessPath = joinPath(accessRoot, entry.name);
    return { identityPath: identityMap.identityFor(accessPath).identityPath, accessPath, entry };
  });
  return async (identityPath: string) => {
    const current = await candidate(identityPath);
    if (!current) return null;
    const options = { ignoreRule, applicationRootPath };
    if (!(await filterResolutionCandidates([current], options)).length) return null;
    const claim = await resolverPipeline.resolvePath({ candidate: current, collectionContext: { collectionType: null },
      peekDirectory: async directory => {
        const listing = await vfs.list(directory.accessPath);
        const candidates = await filterResolutionCandidates(classify(directory.accessPath, listing.entries), options);
        return { listing, candidates };
      } });
    return claim ? { Id: claim.Id, Type: nativeItemDescriptor(claim.nativeType).type,
      Name: claim.draft.Name, Path: claim.identityPath } : null;
  };
}
