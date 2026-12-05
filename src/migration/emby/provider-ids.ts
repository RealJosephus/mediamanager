import { ordinalIgnoreCaseKey } from '../../storage/ordinal-comparer.js';
import { same } from './format.js';
import type { ProviderId } from './format.js';

type ProviderRows = readonly ProviderId[] | null | undefined;
export type ProviderConflict = {
  provider: string; source: ProviderId[]; target: ProviderId[];
  previousSource: ProviderId[]; previousTarget: ProviderId[];
};
interface ProviderMergeOptions {
  pending?: Pick<ReadonlyMap<string, unknown>, 'has' | 'keys'> | false;
  owed?: Pick<ReadonlyMap<string, unknown>, 'has' | 'keys'> | false;
  legacy?: boolean;
  targetType: 'emby' | 'jellyfin';
  issue(status: 'conflict' | 'origin-only', reason: string, evidence?: ProviderConflict): void;
  rememberTargetEdit?(provider: string): void;
}

function byProvider(rows: ProviderRows) {
  const result = new Map<string, ProviderId[]>();
  for (const pair of rows ?? []) {
    const key = ordinalIgnoreCaseKey(pair[0]);
    const group = result.get(key);
    if (group) group.push(pair);
    else result.set(key, [pair]);
  }
  return result;
}

const values = (pairs: readonly ProviderId[]) => pairs.map(([, value]) => value).sort();
const sameProvider = (left: readonly ProviderId[], right: readonly ProviderId[]) => same(values(left), values(right));

export function mergeProviderIds(source: ProviderRows, target: ProviderRows, baseSource: ProviderRows, baseTarget: ProviderRows, {
  pending, owed, legacy, targetType, issue, rememberTargetEdit,
}: ProviderMergeOptions): ProviderId[] {
  const input = byProvider(source);
  const existing = byProvider(target);
  const beforeInput = byProvider(baseSource);
  const beforeTarget = byProvider(baseTarget);
  const result = new Map(existing);
  const keys = new Set([
    ...input.keys(), ...existing.keys(), ...beforeInput.keys(), ...beforeTarget.keys(),
    ...(pending ? pending.keys() : []), ...(owed ? owed.keys() : []),
  ]);
  for (const provider of keys) {
    const source = input.get(provider) ?? [], target = existing.get(provider) ?? [];
    const previousSource = beforeInput.get(provider) ?? [], previousTarget = beforeTarget.get(provider) ?? [];
    if (sameProvider(source, target)) continue;
    const conflict = (reason: string) => issue('conflict', reason, { provider, source, target, previousSource, previousTarget });
    if (pending && pending.has(provider)) {
      conflict('unresolved provider ID conflict');
      continue;
    }
    if (legacy && !sameProvider(previousSource, previousTarget)) {
      conflict('older exchange recorded a conflict for the provider list');
      continue;
    }
    const editedTarget = !sameProvider(target, previousTarget);
    if (!(owed && owed.has(provider)) && sameProvider(source, previousSource)) {
      // Keep an edit made on the destination eligible for the return trip, even
      // though the next receipt will already describe that destination value.
      if (baseTarget && editedTarget) rememberTargetEdit?.(provider);
      continue;
    }
    if (target.length > 1 || source.length > 1 || previousSource.length > 1 || previousTarget.length > 1) {
      conflict('provider key has multiple native entries');
      continue;
    }
    if (editedTarget) {
      conflict(baseTarget ? 'both endpoints edited the provider ID' : 'target already has a different provider ID');
      continue;
    }
    const [pair] = source;
    if (targetType === 'emby' && pair && (!pair[0] || /[=|]/u.test(pair[0]) || pair[1]?.includes('|'))) {
      issue('origin-only', 'provider ID contains an Emby delimiter: ' + provider);
      continue;
    }
    if (pair) result.set(provider, [[target[0]?.[0] ?? pair[0], pair[1]]]);
    else result.delete(provider);
  }
  return [...result.values()].flat().sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}
