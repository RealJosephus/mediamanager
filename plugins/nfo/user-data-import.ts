// BaseNfoParser imports are ordered and only persist when its item already has an ID.
import { nativeGuid } from '@mediamanager/plugin-sdk/users/native';
import { nativeDate } from '@mediamanager/plugin-sdk/sessions/user-data';
import type { PostgresStore } from '../../src/database/query-contracts.js';
import type { UserDataValues } from '../../src/sessions/user-data-contracts.js';
import type { ReadNfoConfiguration } from './configuration.js';
import type { NfoUserDataImport, NfoUserDataItem } from './types.js';

interface NfoUserLookup {
  rows(table: 'Users', selection: { where: { Id: string } }): Promise<readonly unknown[]>;
}

type ImportValues = Pick<UserDataValues, 'LastPlayedDate' | 'PlayCount' | 'Played'>;

export interface NfoUserDataServices {
  getConfiguration: ReadNfoConfiguration;
  store?: Pick<PostgresStore<NfoUserLookup>, 'run'>;
  userData?: {
    readTransient(userId: string, item: NfoUserDataItem): Promise<ImportValues>;
    mutate(userId: string, item: NfoUserDataItem, change: (data: ImportValues) => void, reason: 'Import'): Promise<unknown>;
  };
}

const hasPersistentId = (item: NfoUserDataItem) => !!item.Id && !/^0{32}$/.test(item.Id.replaceAll('-', ''));

export async function applyNfoUserDataEntry(entry: NfoUserDataImport, { getConfiguration, userData, store }: NfoUserDataServices): Promise<boolean> {
  let userId: string;
  try { userId = nativeGuid(getConfiguration().UserId); } catch { return false; }
  if (!store) throw new TypeError('NFO import requires a user data store.');
  if (!(await store.run(db => db.rows('Users', { where: { Id: userId } }))).length) return false;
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
  { getConfiguration, userData, store }: NfoUserDataServices): Promise<{ applied: number; ignored: number }> {
  const imports = result.UserDataImports ?? [];
  let applied = 0;
  for (const entry of imports) if (await applyNfoUserDataEntry(entry, { getConfiguration, userData, store })) applied++;
  return { applied, ignored: imports.length - applied };
}
