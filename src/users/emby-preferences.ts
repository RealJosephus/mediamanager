import { nativeGuid } from './native.js';
import type { UserDatabase } from './user-contracts.js';

export const skipModes = ['None', 'ShowButton', 'AutoSkip'] as const;
export interface EmbyPreferences {
  IntroSkipMode: typeof skipModes[number];
  ResumeRewindSeconds: number;
}

// Emby Web edits one tag list with a mode selector. Leave mixed Jellyfin
// policies intact so saving an unrelated field preserves both restrictions.
export function embyUserFields<T extends { Configuration: object; Policy?: unknown }>(user: T, preferences: EmbyPreferences) {
  const policy = user.Policy;
  const result = { ...user, Configuration: { ...user.Configuration, ...preferences } };
  if (policy && typeof policy === 'object' && 'AllowedTags' in policy && Array.isArray(policy.AllowedTags)
    && policy.AllowedTags.length && 'BlockedTags' in policy && Array.isArray(policy.BlockedTags) && !policy.BlockedTags.length) {
    return { ...result, Policy: { ...policy, BlockedTags: policy.AllowedTags, AllowedTags: [], IsTagBlockingModeInclusive: true } };
  }
  return result;
}

// Keep server-owned preferences separate from the replaceable UserSettings dictionary.
const scope = { ItemId: '00000000-0000-0000-0000-000000000000', Client: 'emby-userconfiguration' };

export async function readEmbyPreferenceList(database: UserDatabase, ids: readonly string[]): Promise<EmbyPreferences[]> {
  if (!ids.length) return [];
  const keys = ids.map(nativeGuid);
  const preferences = new Map<string, EmbyPreferences>();
  for (const id of keys) preferences.set(id, { IntroSkipMode: 'None', ResumeRewindSeconds: 0 });
  const rows = await database.rows('CustomItemDisplayPreferences', { where: scope,
    whereIn: { UserId: [...preferences.keys()], Key: ['IntroSkipMode', 'ResumeRewindSeconds'] } });
  for (const row of rows) {
    const entry = preferences.get(row.UserId)!;
    if (row.Key === 'IntroSkipMode') entry.IntroSkipMode = skipModes.find(mode => mode === row.Value) ?? 'None';
    if (row.Key === 'ResumeRewindSeconds') {
      const seconds = Number(row.Value);
      if (Number.isInteger(seconds) && seconds >= 0 && seconds <= 2147483647) entry.ResumeRewindSeconds = seconds;
    }
  }
  return keys.map(id => preferences.get(id)!);
}

export async function readEmbyPreferences(database: UserDatabase, id: string): Promise<EmbyPreferences> {
  return (await readEmbyPreferenceList(database, [id]))[0]!;
}

export async function writeEmbyPreferences(database: UserDatabase, id: string, patch: Partial<EmbyPreferences>) {
  for (const [Key, value] of Object.entries(patch)) {
    const where = { ...scope, UserId: nativeGuid(id), Key };
    const [existing] = await database.rows('CustomItemDisplayPreferences', { where, limit: 1 });
    const Value = String(value);
    if (!existing) await database.insert('CustomItemDisplayPreferences', { ...where, Value });
    else if (existing.Value !== Value) await database.update('CustomItemDisplayPreferences', { Id: existing.Id }, { Value });
  }
}
