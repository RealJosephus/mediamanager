import { nativeGuid } from './native.js';
import type { UserDatabase } from './user-contracts.js';

export const skipModes = ['None', 'ShowButton', 'AutoSkip'] as const;
export interface EmbyPreferences {
  IntroSkipMode: typeof skipModes[number];
  ResumeRewindSeconds: number;
}

// Keep server-owned preferences separate from the replaceable UserSettings dictionary.
const scope = (id: string) => ({
  UserId: nativeGuid(id), ItemId: '00000000-0000-0000-0000-000000000000', Client: 'emby-userconfiguration',
});

export async function readEmbyPreferences(database: UserDatabase, id: string): Promise<EmbyPreferences> {
  const rows = await database.rows('CustomItemDisplayPreferences', { where: scope(id),
    whereIn: { Key: ['IntroSkipMode', 'ResumeRewindSeconds'] } });
  const values = new Map(rows.map(row => [row.Key, row.Value]));
  const seconds = Number(values.get('ResumeRewindSeconds'));
  return {
    IntroSkipMode: skipModes.find(mode => mode === values.get('IntroSkipMode')) ?? 'None',
    ResumeRewindSeconds: Number.isInteger(seconds) && seconds >= 0 && seconds <= 2147483647 ? seconds : 0,
  };
}

export async function writeEmbyPreferences(database: UserDatabase, id: string, patch: Partial<EmbyPreferences>) {
  for (const [Key, value] of Object.entries(patch)) {
    const where = { ...scope(id), Key };
    const [existing] = await database.rows('CustomItemDisplayPreferences', { where, limit: 1 });
    const Value = String(value);
    if (!existing) await database.insert('CustomItemDisplayPreferences', { ...where, Value });
    else if (existing.Value !== Value) await database.update('CustomItemDisplayPreferences', { Id: existing.Id }, { Value });
  }
}
