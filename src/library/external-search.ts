import type { PostgresItemQuery } from '../database/postgres-item-query-contracts.js';
import { clrTrim } from '../metadata/whitespace.js';
import type { HostedSearchProvider, PluginSearchQuery } from '../plugins/search-provider.js';
import { idKey, nonemptyId } from './records.js';

export type ExternalCandidates = readonly { readonly id: string; readonly score: number }[];

/** Consume separate bounded streams before taking a catalog connection.
 * A failed cursor contributes no prefix. Ties follow registration priority,
 * independent of network completion order. Access is checked later in SQL. */
export async function collectExternalSearch(providers: readonly HostedSearchProvider[], input: PostgresItemQuery,
  userId: string | undefined, signal: AbortSignal | undefined, warn: (message: string) => unknown): Promise<ExternalCandidates | undefined> {
  signal?.throwIfAborted();
  const limit = input.limit ?? 100;
  if (!providers.length || !input.searchterm || !clrTrim(input.searchterm) || limit <= 0) return;
  const query: PluginSearchQuery = {
    searchTerm: input.searchterm, limit,
    user: userId && nonemptyId(userId) ? { Id: userId } : null, parentId: input.parentid ?? null,
    includeItemTypes: input.includeitemtypes ?? [], excludeItemTypes: input.excludeitemtypes ?? [], mediaTypes: input.mediatypes ?? [],
  };
  const cancellation = signal ?? new AbortController().signal;
  const batches = await Promise.all([...providers].sort((a, b) => a.priority - b.priority).map(async provider => {
    try {
      cancellation.throwIfAborted();
      if (!provider.canSearch(query)) return;
      const candidates: { id: string; score: number }[] = [];
      let count = 0;
      for await (const row of await provider.search(query, cancellation)) {
        cancellation.throwIfAborted();
        const id = row?.ItemId, score = row?.Score;
        if (typeof id !== 'string' || !/^(?:[\da-f]{32}|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/iu.test(id) ||
            typeof score !== 'number' || !Number.isFinite(Math.fround(score))) throw new TypeError('Invalid search reference.');
        if (nonemptyId(id)) candidates.push({ id: idKey(id), score: Math.fround(score) });
        if (++count >= limit) break;
      }
      return { provider, candidates };
    } catch {
      cancellation.throwIfAborted();
      if (provider.admitted()) {
        try { warn(`Search provider '${provider.name}' failed.`); } catch { /* Logging must not break fallback search. */ }
      }
    }
  }));
  cancellation.throwIfAborted();
  // Keep the original occurrence order for PostgreSQL's tie breaker.
  const rows = batches.flatMap(batch => batch?.provider.admitted() ? batch.candidates : []);
  if (rows.length) return rows;
}
