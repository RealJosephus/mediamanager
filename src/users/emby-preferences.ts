import { nativeGuid, subtitleModes } from './native.js';
import { embySubtitlePolicy } from './subtitle-permissions.js';
import type { UserDatabase } from './user-contracts.js';

export const skipModes = ['None', 'ShowButton', 'AutoSkip'] as const;
export interface EmbyPreferences {
  IntroSkipMode: typeof skipModes[number];
  ResumeRewindSeconds: number;
  ShowSubtitlesOnSkipBack: boolean;
  AudioLanguages: string;
  SubtitleLanguages: string;
  PreferHearingImpaired: boolean;
}

export interface PlaybackPreferences {
  audioLanguages?: readonly string[];
  subtitleLanguages?: readonly string[];
  hearingImpaired?: boolean;
  showSubtitlesOnSkipBack?: boolean;
}

const defaults: EmbyPreferences = {
  IntroSkipMode: 'None', ResumeRewindSeconds: 0, ShowSubtitlesOnSkipBack: false,
  AudioLanguages: '', SubtitleLanguages: '', PreferHearingImpaired: false,
};

const languages = [['AudioLanguagePreference', 'AudioLanguages'],
  ['SubtitleLanguagePreference', 'SubtitleLanguages']] as const;
const always = subtitleModes.indexOf('Always');

// Keep a single native language and a Jellyfin enum in Users. Only the
// Emby projection can have more than one language or the SDH preference.
export function splitTrackPreferences(values: Record<string, unknown>, previous: {
  AudioLanguagePreference: string | null; SubtitleLanguagePreference: string | null; SubtitleMode: number;
}, emby?: Partial<EmbyPreferences>) {
  const patch: Partial<EmbyPreferences> = { ...emby };
  for (const [field, key] of languages) {
    if (!Object.hasOwn(values, field)) continue;
    const raw = values[field];
    if (emby && typeof raw === 'string' && raw.includes(',')) {
      const list = [...new Set(raw.split(',').map(s => s.trim()).filter(Boolean))];
      values[field] = list[0] ?? '';
      patch[key] = list.length > 1 ? list.join(',') : '';
    } else if (emby || (raw ?? '') !== (previous[field] ?? '')) {
      patch[key] = '';
    }
  }
  if (Object.hasOwn(values, 'SubtitleMode')) {
    if (emby && values.SubtitleMode === subtitleModes.length) {
      values.SubtitleMode = always;
      patch.PreferHearingImpaired = true;
    } else if (emby || values.SubtitleMode !== previous.SubtitleMode) {
      patch.PreferHearingImpaired = false;
    }
  }
  return patch;
}

export function playbackPreferences(config: object, settings: EmbyPreferences): PlaybackPreferences {
  const fields: Record<string, unknown> = { ...config };
  const list = (name: string, value: string) => {
    if (!value) return;
    const parts = value.split(',');
    return parts[0] === fields[name] ? parts : undefined;
  };
  return {
    audioLanguages: list('AudioLanguagePreference', settings.AudioLanguages),
    subtitleLanguages: list('SubtitleLanguagePreference', settings.SubtitleLanguages),
    hearingImpaired: settings.PreferHearingImpaired && (fields.SubtitleMode === 'Always' || fields.SubtitleMode === always),
    showSubtitlesOnSkipBack: settings.ShowSubtitlesOnSkipBack,
  };
}

// Emby Web edits one tag list with a mode selector. Leave mixed Jellyfin
// policies intact so saving an unrelated field preserves both restrictions.
export function embyUserFields<T extends { Configuration: object; Policy?: unknown }>(user: T, preferences: EmbyPreferences) {
  const policy = user.Policy;
  const { IntroSkipMode, ResumeRewindSeconds, ShowSubtitlesOnSkipBack } = preferences;
  const { audioLanguages, subtitleLanguages, hearingImpaired } = playbackPreferences(user.Configuration, preferences);
  const result = { ...user, Configuration: { ...user.Configuration, IntroSkipMode, ResumeRewindSeconds, ShowSubtitlesOnSkipBack,
    ...(audioLanguages && { AudioLanguagePreference: audioLanguages.join(',') }),
    ...(subtitleLanguages && { SubtitleLanguagePreference: subtitleLanguages.join(',') }),
    ...(hearingImpaired && { SubtitleMode: 'HearingImpaired' }),
  } };
  if (!policy || typeof policy !== 'object') return result;
  const tags = 'AllowedTags' in policy && Array.isArray(policy.AllowedTags) && policy.AllowedTags.length
    && 'BlockedTags' in policy && Array.isArray(policy.BlockedTags) && !policy.BlockedTags.length
    ? { BlockedTags: policy.AllowedTags, AllowedTags: [], IsTagBlockingModeInclusive: true } : {};
  // The hosted editor gates search and file removal independently.
  const elevated = 'IsAdministrator' in policy && policy.IsAdministrator === true;
  return { ...result, Policy: { ...policy, ...tags,
    ...('EnableSubtitleManagement' in policy && embySubtitlePolicy(policy, elevated)),
  } };
}

// Keep server-owned preferences separate from the replaceable UserSettings dictionary.
const scope = { ItemId: '00000000-0000-0000-0000-000000000000', Client: 'emby-userconfiguration' };

export function newEmbyPreferenceRows(id: string, settings: Partial<EmbyPreferences>) {
  return (Object.keys(defaults) as (keyof EmbyPreferences)[]).flatMap(Key => {
    const value = settings[Key];
    return value == null || value === defaults[Key] ? [] : [{ ...scope, UserId: nativeGuid(id), Key, Value: String(value) }];
  });
}

export async function readEmbyPreferenceList(database: UserDatabase, ids: readonly string[]): Promise<EmbyPreferences[]> {
  if (!ids.length) return [];
  const keys = ids.map(nativeGuid);
  const preferences = new Map<string, EmbyPreferences>();
  for (const id of keys) preferences.set(id, { ...defaults });
  const rows = await database.rows('CustomItemDisplayPreferences', { where: scope,
    whereIn: { UserId: [...preferences.keys()], Key: Object.keys(defaults) } });
  for (const row of rows) {
    const entry = preferences.get(row.UserId)!;
    if (row.Key === 'ShowSubtitlesOnSkipBack' || row.Key === 'PreferHearingImpaired') entry[row.Key] = row.Value === 'true';
    if (row.Key === 'AudioLanguages' || row.Key === 'SubtitleLanguages') entry[row.Key] = row.Value ?? '';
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
  const keys = Object.keys(patch) as (keyof EmbyPreferences)[];
  if (!keys.length) return;
  const rows = await database.rows('CustomItemDisplayPreferences', { where: { ...scope, UserId: nativeGuid(id) },
    whereIn: { Key: keys } });
  for (const Key of keys) {
    const value = patch[Key];
    const where = { ...scope, UserId: nativeGuid(id), Key };
    const existing = rows.find(row => row.Key === Key);
    if (!existing && value === defaults[Key]) continue;
    const Value = String(value);
    if (!existing) await database.insert('CustomItemDisplayPreferences', { ...where, Value });
    else if (existing.Value !== Value) await database.update('CustomItemDisplayPreferences', { Id: existing.Id }, { Value });
  }
}
