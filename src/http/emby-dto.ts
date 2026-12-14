import { BindingError, guidValue, member, type ParsedRequestBody } from './binding.js';
import { userDataCopyOptions } from '../users/user-data-copy.js';
import { skipModes, type EmbyPreferences } from '../users/emby-preferences.js';
import type { UserService } from '../users/user-service.js';

const isObject = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value);

export function embyCreationTemplate(input: ParsedRequestBody) {
  const source = guidValue(member(input, 'CopyFromUserId') ?? undefined, 'CopyFromUserId');
  const value = member(input, 'UserCopyOptions');
  const options = typeof value === 'string' ? value.split(',').filter(Boolean) : value ?? [];
  if (!Array.isArray(options) || options.some(option => !userDataCopyOptions.some(entry => entry.Id === option))
    || (!source && options.length)) throw new BindingError('UserCopyOptions', 'Invalid user copy options.');
  return source ? { source, policy: options.includes('userpolicy'), configuration: options.includes('userconfiguration'),
    data: options.includes('userdata') } : undefined;
}

export function embyLibraryItem(value: unknown): unknown {
  if (!isObject(value) || (value.Type !== 'CollectionFolder' && value.Type !== 'UserView')) return value;
  const kind = String(value.CollectionType ?? '').toLowerCase();
  let Subviews: string[];
  switch (kind) {
    case 'movies': Subviews = ['movies', 'collections', 'genres', 'tags', 'folders']; break;
    case 'tvshows': Subviews = ['series', 'suggestions', 'upcoming', 'favorites', 'genres', 'studios', 'episodes', 'folders']; break;
    case 'music': case 'audiobooks': Subviews = ['albums', 'albumartists', 'artists', 'playlists', 'songs', 'genres', 'folders']; break;
    case 'books': Subviews = ['books', 'collections', 'genres', 'tags', 'folders']; break;
    case 'photos': Subviews = ['photos', 'videos', 'folders']; break;
    case '': case 'mixed': Subviews = ['movies', 'series', 'videos', 'genres', 'tags', 'folders']; break;
    default: Subviews = ['videos', 'folders']; break;
  }
  return { ...value, Subviews };
}

export function embyLibraryPage(value: unknown) {
  return isObject(value) && Array.isArray(value.Items) ? { ...value, Items: value.Items.map(embyLibraryItem) } : value;
}

export async function embyUserResponse(value: unknown, users: Pick<UserService, 'embyPreferences'>) {
  if (!isObject(value)) return value;
  const user = isObject(value.User) ? value.User : value;
  if (!isObject(user.Configuration) || typeof user.Id !== 'string') return value;
  const dto = { ...user, Configuration: { ...user.Configuration, ...await users.embyPreferences(user.Id) } };
  return user === value ? dto : { ...value, User: dto };
}

export function embyPreferencePatch(input: ParsedRequestBody, common: object, partial: boolean) {
  const fields = new Set(Object.keys(common).map(key => key.toLowerCase()));
  const patch: Partial<EmbyPreferences> = {};
  for (const [key, value] of Object.entries(input)) {
    const name = key.toLowerCase();
    if (name === 'introskipmode') {
      const mode = value == null ? 'None' : skipModes.find(item => item === value);
      if (!mode) throw new BindingError(key, 'Invalid intro skip mode.');
      patch.IntroSkipMode = mode;
    } else if (name === 'resumerewindseconds') {
      const seconds = value == null ? 0 : typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value;
      if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 0 || seconds > 2147483647) {
        throw new BindingError(key, 'Expected non-negative seconds.');
      }
      patch.ResumeRewindSeconds = seconds;
    } else if (partial && !fields.has(name)) throw new BindingError(key, 'Unsupported configuration field.');
  }
  return patch;
}
