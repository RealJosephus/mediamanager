import { isCliEntry } from '../cli-entry.ts';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { filterEvidenceJson } from './filter-reference-output.ts';

export async function recordCoreFlow(base: string, identities: { folder: unknown; movie: unknown; adminId: unknown }) {
  if (new URL(base).hostname !== '127.0.0.1') throw new Error('Only isolated loopback services are allowed.');
  const records: Array<{ name: string; route: string | URL; method: string; status: number; headers: { contentType: null | string; contentLanguage: null | string }; body: string }> = [] as Array<{ name: string; route: string | URL; method: string; status: number; headers: { contentType: string | null; contentLanguage: string | null; }; body: string; }>;
  let token: undefined;
  const auth = (device: undefined | string = 'core-flow-device') => `MediaBrowser Client="CoreFlow", Device="IsolatedTest", DeviceId="${device}", Version="1.0"${token ? `, Token="${token}"` : ''}`;
  async function call(name: string, route: string | URL, { method = 'GET', body, authenticated = true, contentType = 'application/json', device, headers = {} }: { method?: string; body?: { ItemId: unknown; PositionTicks: number; PlayMethod: string; CanSeek: boolean; IsPaused: boolean; } | { ItemId: unknown; PositionTicks: number; Failed: boolean; } | { Username: string; Pw: string; } | { PlayableMediaTypes: string[]; SupportedCommands: string[]; SupportsMediaControl: true; SupportsPersistentIdentifier: true; } | string | { Name: string; }; authenticated?: boolean; contentType?: string; device?: string; headers?: {} } = {}) {
    const response = await fetch(new URL(route, base), { method, headers: { Accept: 'application/json', ...(authenticated ? { Authorization: auth(device) } : {}), ...(body === undefined ? {} : { 'Content-Type': contentType }), ...headers }, body: (body === undefined ? undefined : contentType === 'application/json' ? JSON.stringify(body) : body as NonNullable<Parameters<typeof fetch>[1]>["body"]) });
    const text = await response.text();
    let value = text;
    try { value = JSON.parse(text); } catch {}
    records.push({ name, route, method, status: response.status, headers: { contentType: response.headers.get('content-type'), contentLanguage: response.headers.get('content-language') }, body: value });
    return value;
  }
  await call('public-users', '/Users/Public', { authenticated: false });
  await call('unauthenticated-users', '/Users', { authenticated: false });
  await call('invalid-login', '/Users/AuthenticateByName', { method: 'POST', body: { Username: 'CoreFlowAdmin', Pw: 'incorrect' } });
  const login = (await call('login', '/Users/AuthenticateByName', { method: 'POST', body: { Username: 'CoreFlowAdmin', Pw: 'isolated-core-flow-password' } }) as (string) & { AccessToken: undefined });
  if (!login.AccessToken) throw new Error('Reference login did not succeed.');
  token = login.AccessToken;
  await call('current-user', '/Users/Me');
  await call('users', '/Users');
  await call('filtered-users', '/Users?isHidden=false&isDisabled=false');
  await call('user-guid-error', '/Users/not-a-guid');
  await call('query-bool-error', '/Users?isHidden=invalid');
  await call('user-missing', '/Users/00000000000000000000000000000099');
  await call('sessions', '/Sessions?deviceId=core-flow-device');
  await call('capabilities', '/Sessions/Capabilities/Full', { method: 'POST', body: { PlayableMediaTypes: ['Video'], SupportedCommands: ['SetVolume'], SupportsMediaControl: true, SupportsPersistentIdentifier: true } });
  await call('sessions-capabilities', '/Sessions?deviceId=core-flow-device');
  const parent = `parentId=${identities.folder}&`;
  await call('items', `/Items?${parent}recursive=true&includeItemTypes=Movie&sortBy=SortName&fields=Overview,Genres,Path,ProviderIds`);
  await call('items-page', `/Items?${parent}recursive=true&includeItemTypes=Movie&sortBy=ProductionYear&sortOrder=Descending&startIndex=1&limit=1`);
  await call('items-search', `/Items?${parent}recursive=true&includeItemTypes=Movie&searchTerm=Alpha`);
  await call('item', `/Items/${identities.movie}`);
  await call('favorite', `/UserFavoriteItems/${identities.movie}`, { method: 'POST' });
  await call('favorites', `/Items?${parent}recursive=true&includeItemTypes=Movie&isFavorite=true`);
  await call('userdata-favorite', `/UserItems/${identities.movie}/UserData`);
  await call('playback-start', '/Sessions/Playing', { method: 'POST', body: { ItemId: identities.movie, PositionTicks: 0, PlayMethod: 'DirectPlay', CanSeek: true, IsPaused: false } });
  await call('playback-progress', '/Sessions/Playing/Progress', { method: 'POST', body: { ItemId: identities.movie, PositionTicks: 36000000000, PlayMethod: 'DirectPlay', CanSeek: true, IsPaused: true } });
  await call('userdata-progress', `/UserItems/${identities.movie}/UserData`);
  await call('playback-stop', '/Sessions/Playing/Stopped', { method: 'POST', body: { ItemId: identities.movie, PositionTicks: 68400000000, Failed: false } });
  await call('userdata-stopped', `/UserItems/${identities.movie}/UserData`);
  await call('unplayed', `/UserPlayedItems/${identities.movie}`, { method: 'DELETE' });
  await call('played', `/UserPlayedItems/${identities.movie}?datePlayed=20260926120000`, { method: 'POST' });
  await call('unfavorite', `/UserFavoriteItems/${identities.movie}`, { method: 'DELETE' });
  await call('logout', '/Sessions/Logout', { method: 'POST' });
  await call('revoked-token', '/Users/Me');
  token = undefined;
  const formLogin = (await call('form-login', '/Users/AuthenticateByName', { method: 'POST', contentType: 'application/x-www-form-urlencoded', body: 'username=CoreFlowReader&pw=isolated-reader-password', device: 'core-flow-reader' }) as (string) & { AccessToken: undefined });
  token = formLogin.AccessToken;
  await call('reader-users', '/Users');
  await call('forbidden-create', '/Users/New', { method: 'POST', body: { Name: 'ForbiddenUser' } });
  await call('forbidden-other-user', `/Items?userId=${identities.adminId}&recursive=true`);
  await call('reader-logout', '/Sessions/Logout', { method: 'POST' });
  return records;
}

if (isCliEntry(import.meta)) {
  const [base, directory, name = 'reference-responses.json'] = process.argv.slice(2);
  const records = await recordCoreFlow(base, JSON.parse(await readFile(path.join(directory, 'identities.json'), 'utf8')));
  await writeFile(path.join(directory, name), filterEvidenceJson(records, new Set(['isolated-core-flow-password', 'isolated-reader-password'])));
  console.log(JSON.stringify(records.map(({ name, status }) => ({ name, status }))));
}
