import type { StorageDirectoryEntry } from '../storage/contracts.js';
import type { nativeContainingFolderPath } from './native-path.js';
import type { ResolvedItemClaim } from './resolved-item-entity.js';
import type { configuredTypeForPath, ScanCollectionContext } from './scan-context.js';

type Work<Result> = Result | PromiseLike<Result>;

export interface ResolverCandidate {
  identityPath: string;
  accessPath: string;
  entry: StorageDirectoryEntry;
}

export type ResolverParent = Parameters<typeof nativeContainingFolderPath>[0] & {
  Id?: string | null;
  NativeType?: string | null;
  nativeType?: string | null;
  ParentId?: string | null;
  IsRoot?: boolean | null;
  IsPhysicalRoot?: boolean | null;
};

export type ResolverCollection = Omit<Partial<ScanCollectionContext>, 'collections' | 'contentTypeOverrides'> & {
  readonly collections?: readonly Partial<ScanCollectionContext['collections'][number]>[];
  readonly contentTypeOverrides?: Parameters<typeof configuredTypeForPath>[0];
};

export interface ResolverDirectorySnapshot {
  candidates: readonly ResolverCandidate[];
  listing?: { deletionSafe?: boolean; complete?: boolean; consistency?: 'snapshot' | 'weak'; directFilesComplete?: boolean };
}

export interface ResolverPeekOptions {
  forExtras?: boolean;
  [option: string]: unknown;
}

export type PeekResolverDirectory = (candidate: ResolverCandidate, options?: ResolverPeekOptions) =>
  Work<ResolverDirectorySnapshot | null | undefined>;

export interface ResolverExtraInput {
  candidate: ResolverCandidate;
  classification: { ruleType?: string; ruleToken?: string };
  isInMixedFolder?: boolean;
  nested?: boolean;
}

interface ResolverDirectoryContext {
  parent?: ResolverParent | null;
  root?: ResolverParent | null;
  collectionContext?: ResolverCollection | null;
  candidates: readonly ResolverCandidate[];
  deletionSafe?: boolean;
  peekDirectory?: PeekResolverDirectory;
  getExtraCandidates?(candidate?: ResolverCandidate | null): Work<readonly ResolverCandidate[]>;
  resolveExtra?(input: ResolverExtraInput): Work<boolean>;
  signal?: AbortSignal;
}

export interface ResolverCandidateContext extends ResolverDirectoryContext {
  candidate: ResolverCandidate;
  available: readonly ResolverCandidate[];
  confirmWeakFile?(): PromiseLike<boolean>;
  confirmWeakDirectory?(): Work<boolean>;
}

export interface ResolverBatchContext extends ResolverDirectoryContext {
  available: readonly ResolverCandidate[];
}

export type ResolverDraft = ResolvedItemClaim['draft'] & { MediaType: string };
export interface ResolverClaim {
  nativeType: string;
  primary: ResolverCandidate;
  itemSource?: ResolverCandidate;
  consumedPaths: readonly (ResolverCandidate | string)[];
  traversal?: 'none' | 'children';
  draft: ResolverDraft;
}
