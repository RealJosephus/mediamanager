// BaseNfoParser imports are ordered and only persist when its item already has an ID.
import { nativeGuid } from '@mediamanager/plugin-sdk/users/native';
import { nativeDate } from '@mediamanager/plugin-sdk/sessions/user-data';
import type { UserDataValues } from '@mediamanager/plugin-sdk/sessions/user-data-contracts';
import type { ReadNfoConfiguration } from './configuration.js';
import type { NfoUserDataImport, NfoUserDataItem } from './types.js';

type ImportValues = Pick<UserDataValues, 'LastPlayedDate' | 'PlayCount' | 'Played'>;

export interface NfoUserDataServices {
  getConfiguration: ReadNfoConfiguration;
  users?: {
    exists?(userId: string): Promise<boolean>;
  };
  userData?: {
    userExists?(userId: string): Promise<boolean>;
    readTransient(userId: string, item: NfoUserDataItem): Promise<ImportValues>;
    mutate(userId: string, item: NfoUserDataItem, change: (data: ImportValues) => void, reason: 'Import'): Promise<unknown>;
  };
}

const hasPersistentId = (item: NfoUserDataItem) => !!item.Id && !/^0{32}$/.test(item.Id.replaceAll('-', ''));

export async function applyNfoUserDataEntry(entry: NfoUserDataImport, { getConfiguration, users, userData }: NfoUserDataServices): Promise<boolean> {
  let userId: string;
  try { userId = nativeGuid(getConfiguration().UserId); } catch { return false; }
  const checkUser = users?.exists
    ? (id: string) => users.exists!(id)
    : userData?.userExists
      ? (id: string) => userData.userExists!(id)
      : null;
  if (!checkUser) throw new TypeError('NFO import requires a user lookup capability.');
  if (!(await checkUser(userId))) return false;
  if (!userData) throw Object.assign(new Error('NFO import requires the user data event service.'), { code: 'metadata-context-required' });
  const apply = (data: ImportValues) => {
    const values: Record<string, unknown> = data;
    values[entry.field] = entry.field === 'LastPlayedDate' ? nativeDate(entry.value) : entry.value;
  };
  if (!hasPersistentId(entry.item)) {
    // BaseNfoProvider parses into a new item with an empty id. Xml parsing still
    // performs GetUserData and mutates that transient value, but never saves it.
    const data = await userData.readTransient(userId, entry.item);
    apply(data);
    return false;
  }
  await userData.mutate(userId, entry.item, apply, 'Import');
  return true;
}

export async function applyNfoUserData(result: { UserDataImports?: readonly NfoUserDataImport[] | null },
  { getConfiguration, users, userData }: NfoUserDataServices): Promise<{ applied: number; ignored: number }> {
  const imports = result.UserDataImports ?? [];
  let applied = 0;
  for (const entry of imports) if (await applyNfoUserDataEntry(entry, { getConfiguration, users, userData })) applied++;
  return { applied, ignored: imports.length - applied };
}
