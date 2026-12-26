import { decodeNativeTextBytes, nativeTextBytes } from '../database/native-text.js';
import type { DeviceDatabase } from './device-contracts.js';
import { domainError } from './native.js';

export interface EmbyDevicePage {
  startIndex: number;
  limit?: number | null;
  sortBy?: string;
  descending: boolean;
  version?: string | null;
}

// On 4.9 and 4.10 a positive offset alone opens a single-entry page.
// 4.11 returns the remainder and also counts an unpaged directory.
const countsUnpaged = (page: EmbyDevicePage) => /^4\.11(?:\.|$)/u.test(page.version ?? '');

// A device may have several signed-in users. The directory key stays with
// the first live registration and the visible details follow the last user.
// Fold registrations before counting or applying any page boundary.
export function embyDirectory(source: string, page: EmbyDevicePage, parameters: unknown[]) {
  const tie = '"WebId" ASC';
  const direction = page.descending ? 'DESC' : 'ASC';
  const order = page.sortBy === 'name'
    ? 'mm_ordinal_ignore_case_key(COALESCE(NULLIF("CustomName", \'\'::bytea), "DeviceName")) ' + direction + ', ' + tie
    : page.sortBy === 'datelastactivity' ? '"DateLastActivity" ' + direction + ', ' + tie
    : '"DateLastActivity" DESC, ' + tie;
  const offset = parameters.push(page.startIndex);
  const limit = parameters.push(page.limit ?? (page.startIndex > 0 && !countsUnpaged(page) ? 1 : null));
  return 'SELECT directory.*, count(*) OVER () AS "__TotalRecordCount" FROM (' + source
    + ' ORDER BY d."DeviceId", d."DateLastActivity" DESC, d."Id" ASC) directory'
    + ' ORDER BY ' + order + ' LIMIT $' + limit + ' OFFSET $' + offset;
}

export function embyDeviceCount(page: EmbyDevicePage, count: number) {
  // The advertised 4.9 line and 4.10 count paged results, even with
  // EnableTotalRecordCount=false, but leave the unbounded count at zero.
  return page.startIndex > 0 || page.limit != null || countsUnpaged(page) ? count : 0;
}

export function isEmbyRegistration(value: string) {
  return /^[1-9]\d{0,15}$/u.test(value) && Number.isSafeInteger(Number(value));
}

// Both the device reported at login and the numeric directory key are
// accepted. Resolve the whole selection before changing any registration.
// A reported value controlled by a client can itself look like a Web key.
export async function resolveEmbyDevices(database: DeviceDatabase, ids: readonly string[], writing = false) {
  const numeric = new Set(ids.filter(isEmbyRegistration));
  const { rows } = await database.client.query<{ Id: string | number; DeviceId: Buffer; FirstLogin: boolean }>(
    `SELECT d."Id", d."DeviceId", NOT EXISTS (SELECT 1 FROM "Devices" previous
       WHERE previous."DeviceId" = d."DeviceId" AND previous."Id" < d."Id") AS "FirstLogin"
     FROM "Devices" d WHERE d."DeviceId" = ANY($1::bytea[]) OR d."Id" = ANY($2::bigint[])
     ORDER BY d."Id"` + (writing ? ' FOR UPDATE OF d' : ''), [ids.map(nativeTextBytes), [...numeric]]);
  const matches = new Map<string, string>();
  const requested = new Set(ids);
  for (const row of rows) {
    const reported = decodeNativeTextBytes(row.DeviceId);
    if (!row.FirstLogin) continue;
    numeric.delete(String(row.Id));
    for (const key of [String(row.Id), reported]) {
      if (!requested.has(key)) continue;
      const previous = matches.get(key);
      if (previous !== undefined && previous !== reported) throw domainError(409, 'Ambiguous device identifier.');
      matches.set(key, reported);
    }
  }
  // Never reinterpret a stale Web key as a different login's reported
  // identifier. Numeric clients are still addressable by their own Web key.
  return ids.map(id => numeric.has(id) ? undefined : matches.get(id));
}
