import { nativeFileName } from './native-path.js';
import { filterResolutionCandidates } from './resolution-ignore.js';
import { nativeItemDescriptor } from './native-item-entity.js';
import { joinPath } from '../storage/paths.js';
import { identityPathStyle } from '../storage/uri.js';

/** Resolve an intro identity through the normal storage and single-item resolvers. */
export function createIntroPathResolver({ vfs, identityMap, ignoreRule, resolverPipeline, applicationRootPath }) {
  const candidate = async identityPath => {
    const style = identityPathStyle(identityPath);
    const accessPath = identityMap.resolve({ identityPath, style });
    let entry;
    try { entry = await vfs.stat(accessPath); }
    catch (error) {
      if (!['not-found', 'ENOENT'].includes(error.code)) throw error;
      return null;
    }
    return { identityPath, accessPath, entry: { ...entry, name: nativeFileName(identityPath, { windows: style === 'windows' }) } };
  };
  const classify = (accessRoot, entries) => entries.map(entry => {
    const accessPath = joinPath(accessRoot, entry.name);
    return { identityPath: identityMap.identityFor(accessPath).identityPath, accessPath, entry };
  });
  return async identityPath => {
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
