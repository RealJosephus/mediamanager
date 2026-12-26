import type { ResolverBatchContext, ResolverCandidate, ResolverCandidateContext, ResolverClaim } from '../library/directory-resolver-contracts.js';
import { preserveResolutionReadFailure } from '../library/directory-item-resolver.js';
import { nativeItemDescriptor, nativeItemTypes } from '../library/native-item-schema.js';
import { nativeDirectoryName, nativeFileName } from '../library/native-path.js';

type Work<T> = T | PromiseLike<T>;
export interface PluginResolverEntry {
  readonly name: string;
  readonly kind: 'file' | 'directory';
  readonly directoryName: string;
}

export interface PluginResolverSnapshot {
  /** These objects are the handles for this invocation. Do not copy them into a claim. */
  readonly entries: readonly PluginResolverEntry[];
  readonly complete: boolean;
}

export interface PluginResolverBatch extends PluginResolverSnapshot {
  readonly collectionType: string | null;
  readonly parentType: string | null;
  readonly signal: AbortSignal;
  /** Only immediate children of an observed, filtered directory are visible. */
  children(entry: PluginResolverEntry): Promise<PluginResolverSnapshot>;
}

export interface PluginResolverContext extends PluginResolverBatch {
  readonly candidate: PluginResolverEntry;
}

export interface PluginResolvedItem {
  readonly type: string;
  readonly primary: PluginResolverEntry;
  /** Use a verified direct child as the identity of an item represented by its directory. */
  readonly itemSource?: PluginResolverEntry;
  /** Additional siblings owned by this item. Primary and itemSource are implicit. */
  readonly consume?: readonly PluginResolverEntry[];
  readonly name: string;
  readonly seriesName?: string;
  readonly indexNumber?: number;
  readonly parentIndexNumber?: number;
  readonly productionYear?: number;
  readonly mixed?: boolean;
  readonly traverse?: boolean;
}

type SingleResult = PluginResolvedItem | { readonly withhold: true } | null | undefined;
export interface PluginItemResolver {
  readonly id: string;
  /** Jellyfin item types, such as Book, Movie, or MusicAlbum. */
  readonly types: readonly string[];
  /** Lowest first, with zero preceding core recognition. */
  readonly priority?: number;
  readonly collections?: readonly (string | null)[];
  resolveFile?(context: PluginResolverContext): Work<SingleResult>;
  resolveDirectory?(context: PluginResolverContext): Work<SingleResult>;
  /** Unclaimed siblings pass to the single-item chain. */
  resolveMultiple?(context: PluginResolverBatch): Work<readonly PluginResolvedItem[] | null | undefined>;
}

const supported = new Map(nativeItemTypes.map(nativeItemDescriptor).filter(item => item.resolverCreation)
  .map(item => [item.type, item]));
type Track = <T>(work: Promise<T>) => Promise<T>;
type Withheld = { withhold: true };
type Single = (context: ResolverCandidateContext) => Promise<ResolverClaim | Withheld | null>;
type Multiple = (context: ResolverBatchContext) => Promise<{ items: ResolverClaim[]; extraFiles: ResolverCandidate[] } | null>;

export interface HostedItemResolver {
  readonly id: string;
  readonly priority: number;
  readonly nativeTypes: Readonly<Record<string, { isFolder: boolean }>>;
  readonly productionMediaScope: string;
  readonly resolveFile?: Single;
  readonly resolveDirectory?: Single;
  readonly resolveMultiple?: Multiple;
}

function declaration(provider: Partial<PluginItemResolver>) {
  const { id, priority = 0, types, collections } = provider;
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,95}$/u.test(id) || !Number.isSafeInteger(priority) ||
      !Array.isArray(types) || !types.length || types.length !== new Set(types).size ||
      collections !== undefined && (!Array.isArray(collections) || !collections.length ||
        Array.from(collections).some(value => value !== null && (typeof value !== 'string' || !value)))) {
    throw new TypeError('Invalid item resolver declaration.');
  }
  const descriptors = new Map<string, ReturnType<typeof nativeItemDescriptor>>();
  for (const type of types) {
    const descriptor = supported.get(type);
    if (!descriptor) throw new TypeError('Unsupported library item type.');
    descriptors.set(type, descriptor);
  }
  const hooks = [provider.resolveFile, provider.resolveDirectory, provider.resolveMultiple];
  if (!hooks.some(hook => typeof hook === 'function') ||
      hooks.some(hook => hook !== undefined && typeof hook !== 'function')) {
    throw new TypeError('An item resolver requires callable resolution hooks.');
  }
  return { id, priority, descriptors, filter: collections && new Set(collections) };
}

function itemColumns(item: PluginResolvedItem) {
  const { seriesName, indexNumber, parentIndexNumber, productionYear, mixed } = item;
  if (seriesName !== undefined && typeof seriesName !== 'string' || mixed !== undefined && typeof mixed !== 'boolean' ||
      [indexNumber, parentIndexNumber, productionYear].some(value =>
        value !== undefined && (!Number.isInteger(value) || value < -2147483648 || value > 2147483647))) {
    throw new TypeError('Invalid resolved item metadata.');
  }
  return {
    ...(seriesName === undefined ? {} : { SeriesName: seriesName }),
    ...(indexNumber === undefined ? {} : { IndexNumber: indexNumber }),
    ...(parentIndexNumber === undefined ? {} : { ParentIndexNumber: parentIndexNumber }),
    ...(productionYear === undefined ? {} : { ProductionYear: productionYear }),
    ...(mixed === undefined ? {} : { IsInMixedFolder: mixed })
  };
}

export function hostedItemResolver(owner: string, value: object, lifetime: AbortSignal, admitted: () => boolean,
  track: Track): HostedItemResolver {
  const provider = value as PluginItemResolver;
  const { id, priority, descriptors, filter } = declaration(provider);
  const { resolveFile, resolveDirectory, resolveMultiple } = provider;
  const name = 'plugin:' + owner + '/' + id;

  function run<T>(input: ResolverBatchContext, resolve: (context: PluginResolverBatch,
    view: (entry: ResolverCandidate) => PluginResolverEntry, claim: (item: PluginResolvedItem) => ResolverClaim) => Promise<T>) {
    const collectionType = input.collectionContext?.collectionType ?? null;
    if (filter && !filter.has(collectionType)) return Promise.resolve(null);
    const signal = input.signal ? AbortSignal.any([input.signal, lifetime]) : lifetime;
    let active = true;
    function check() {
      signal.throwIfAborted();
      if (!active || !admitted()) throw new Error('The directory resolution is no longer active.');
    }
    const views = new WeakMap<ResolverCandidate, PluginResolverEntry>();
    const originals = new WeakMap<PluginResolverEntry, ResolverCandidate>();
    function view(entry: ResolverCandidate) {
      let result = views.get(entry);
      if (!result) {
        result = Object.freeze({ name: entry.entry.name, kind: entry.entry.kind,
          directoryName: nativeFileName(nativeDirectoryName(entry.identityPath)) ?? '' });
        views.set(entry, result);
        originals.set(result, entry);
      }
      return result;
    }
    function original(entry: PluginResolverEntry) {
      const result = originals.get(entry);
      if (!result) throw new TypeError('An item resolver must return entries from the current observation.');
      return result;
    }
    function claim(item: PluginResolvedItem): ResolverClaim {
      const { type, name, traverse, consume = [], itemSource } = item;
      const descriptor = descriptors.get(type);
      const primary = original(item.primary);
      const source = itemSource === undefined ? undefined : original(itemSource);
      if (!descriptor || typeof name !== 'string' || !name || !Array.isArray(consume) ||
          traverse !== undefined && typeof traverse !== 'boolean' ||
          traverse && (!descriptor.isFolder || primary.entry.kind !== 'directory')) {
        throw new TypeError('Invalid resolved library item.');
      }
      return { nativeType: descriptor.nativeType, primary, ...(source && { itemSource: source }),
        consumedPaths: [primary, ...(source ? [source] : []), ...Array.from(consume, original)],
        traversal: traverse ? 'children' : 'none',
        draft: { Name: name, MediaType: descriptor.mediaType, IsFolder: descriptor.isFolder,
          SourceType: 'Library', columns: itemColumns(item) } };
    }
    let entries: readonly PluginResolverEntry[] | undefined;
    const context: PluginResolverBatch = {
      signal, collectionType, parentType: input.parent?.NativeType ?? input.parent?.Type ?? null,
      get entries() { check(); return entries ??= Object.freeze(input.available.map(view)); },
      complete: input.deletionSafe === true,
      async children(entry) {
        check();
        const candidate = original(entry);
        if (candidate.entry.kind !== 'directory' || !input.available.includes(candidate)) {
          throw new TypeError('Expected an immediate directory in the current observation.');
        }
        return track((async () => {
          const snapshot = await input.peekDirectory?.(candidate);
          check();
          return Object.freeze({ complete: snapshot?.listing?.deletionSafe === true,
            entries: Object.freeze((snapshot?.candidates ?? []).map(view)) });
        })());
      }
    };
    return track((async () => {
      try {
        check();
        const result = await resolve(context, view, claim);
        check();
        return result;
      } catch (cause) {
        // A broken or revoked provider must never turn an existing item into
        // an apparent deletion during this directory's reconciliation.
        throw preserveResolutionReadFailure(new Error('Failed to resolve items with ' + name, { cause }));
      } finally { active = false; }
    })());
  }
  const single = (hook: NonNullable<PluginItemResolver['resolveFile']>): Single => input =>
    run(input, async (context, view, claim) => {
      const result = await hook.call(provider, Object.freeze(Object.assign(context, { candidate: view(input.candidate) })));
      if (result == null) return null;
      if ('withhold' in result) {
        if (result.withhold !== true || Reflect.ownKeys(result).length !== 1) throw new TypeError('Invalid withheld item.');
        return { withhold: true as const };
      }
      return claim(result);
    });
  const multiple: Multiple = input => run(input, async (context, _view, claim) => {
    const result = await resolveMultiple!.call(provider, Object.freeze(context));
    if (result == null) return null;
    if (!Array.isArray(result)) throw new TypeError('Expected an array of resolved library items.');
    if (!result.length) return null;
    const items = Array.from(result, claim);
    const consumed = new Set(items.flatMap(item => item.consumedPaths));
    return { items, extraFiles: input.available.filter(candidate => !consumed.has(candidate)) };
  });
  return Object.freeze({ id: name, priority, productionMediaScope: name,
    nativeTypes: Object.freeze(Object.fromEntries(Array.from(descriptors.values(),
      descriptor => [descriptor.nativeType, Object.freeze({ isFolder: descriptor.isFolder })]))),
    ...(resolveFile && { resolveFile: single(resolveFile) }),
    ...(resolveDirectory && { resolveDirectory: single(resolveDirectory) }),
    ...(resolveMultiple && { resolveMultiple: multiple }) });
}
