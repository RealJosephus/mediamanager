import { defaultConfiguration, preferenceNames, subtitleModes } from '../../users/native.js';
import { newEmbyPreferenceRows, skipModes, splitTrackPreferences, type EmbyPreferences } from '../../users/emby-preferences.js';
import { failureProperty } from '../../core/operation-failure.js';
import { accountConfiguration } from './account-policy.js';
import type { ExchangeReport } from './exchange-contracts.js';

const flags = ['PlayDefaultAudioTrack', 'DisplayMissingEpisodes', 'DisplayCollectionsView', 'HidePlayedInLatest',
  'RememberAudioSelections', 'RememberSubtitleSelections', 'EnableNextEpisodeAutoPlay'] as const;
const views = ['OrderedViews', 'GroupedFolders', 'MyMediaExcludes', 'LatestItemsExcludes'] as const;
const playbackPreferences = new Set<string>([...flags, ...views, 'SubtitleMode', 'ShowSubtitlesOnSkipBack',
  'IntroSkipMode', 'ResumeRewindSeconds']);
export const isPlaybackPreference = (field: string) => playbackPreferences.has(field);

// Only copy playback and presentation preferences on first creation.
// Passwords, authentication choices and policy grants have separate paths.
export async function importedPreferences(root: string | undefined, account: unknown, guid: unknown, id: string,
  report: ExchangeReport, ambiguous: ReadonlySet<string>, folder: (value: string) => string) {
  const defaults = defaultConfiguration();
  const settings: Record<string, unknown> = {};
  const preferences: { Kind: number; Value: string }[] = [];
  let source: unknown;
  const retained = (key: string) => report('origin-only', 'user', id, key, 'unrecognized preference preserved in the source');
  try { source = await accountConfiguration(root, account, guid, ambiguous); }
  catch { retained('configuration'); }
  const value = (key: string) => failureProperty(source, key);
  const flag = (key: string, fallback: boolean) => {
    const raw = value(key);
    if (raw === true || raw === 'true' || raw === '1') return true;
    if (raw === false || raw === 'false' || raw === '0') return false;
    if (raw != null && raw !== '') retained(key);
    return fallback;
  };
  for (const key of flags) settings[key] = Number(flag(key, defaults[key]));
  for (const key of ['AudioLanguagePreference', 'SubtitleLanguagePreference']) {
    const raw = value(key);
    if (typeof raw === 'string' && raw.trim()) settings[key] = raw.trim();
  }
  const mode = value('SubtitleMode');
  if (mode != null && mode !== '') {
    const index = [...subtitleModes, 'HearingImpaired'].findIndex(name => name === mode);
    if (index >= 0) settings.SubtitleMode = index;
    else retained('SubtitleMode');
  }
  const extra: Partial<EmbyPreferences> = splitTrackPreferences(settings,
    { AudioLanguagePreference: null, SubtitleLanguagePreference: null, SubtitleMode: 0 }, {});
  extra.ShowSubtitlesOnSkipBack = flag('ShowSubtitlesOnSkipBack', false);
  const skip = value('IntroSkipMode');
  if (skip) {
    const name = skipModes.find(entry => entry === skip);
    if (name) extra.IntroSkipMode = name;
    else retained('IntroSkipMode');
  }
  const rewind = value('ResumeRewindSeconds');
  if (rewind != null && rewind !== '') {
    if (/^\d+$/.test(String(rewind)) && Number(rewind) <= 2147483647) extra.ResumeRewindSeconds = Number(rewind);
    else retained('ResumeRewindSeconds');
  }
  for (const key of views) {
    const list = value(key);
    if (!list || Array.isArray(list) && !list.length) continue;
    try {
      if (!Array.isArray(list) || list.some(item => typeof item !== 'string')) throw Error('Invalid library list');
      const mapped = list.map(item => folder(item));
      const name = key === 'LatestItemsExcludes' ? 'LatestItemExcludes' : key;
      preferences.push({ Kind: preferenceNames.indexOf(name), Value: mapped.join(',') });
    } catch { retained(key); }
  }
  return { settings, preferences, custom: newEmbyPreferenceRows(id, extra) };
}
