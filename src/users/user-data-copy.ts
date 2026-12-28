import { nativeTextBytes } from '../database/native-text.js';
import { quoteIdentifier as q, tableDefinition } from '../database/model.js';
import { nativeGuid, domainError, permissionNames } from './native.js';
import { subtitlePermissions } from './subtitle-permissions.js';
import { searchHistoryClient, searchHistoryKey } from '../sessions/search-history.js';
import { spokenClient } from '../sessions/spoken-preferences.js';
import { copyHomeSections } from './emby-home-sections.js';
import { embyUserFields, readEmbyPreferences, writeEmbyPreferences, type EmbyPreferences } from './emby-preferences.js';
import type { DisplayPreferencesService } from './display-preferences-service.js';
import type { SessionService } from '../sessions/service.js';
import type { UserDatabase, UserSnapshot, UserStore } from './user-contracts.js';
import type { UserService } from './user-service.js';

type UserDto = ReturnType<UserService['getUserDto']>;
type UserSettings = Awaited<ReturnType<DisplayPreferencesService['getUserSettings']>>;

interface UserDataCopyServices {
  store: UserStore & { serializeWrites<Result>(operation: (database: UserDatabase) => Result | PromiseLike<Result>): Promise<Result> };
  users: Pick<UserService, 'loadUser' | 'updateConfiguration' | 'getUser' | 'emit' | 'getUserDto' | 'updatePolicy'>;
  displayPreferences: Pick<DisplayPreferencesService, 'getUserSettings' | 'updateUserSettings'>;
  sessions: Pick<SessionService, 'sendMessageToUserSessions'>;
  onError?: (error: unknown) => unknown;
}

interface SourceSnapshot {
  original: UserSnapshot;
  settings: UserSettings | null;
}

export const userDataCopyOptions = Object.freeze([
  { Name: 'User Policy (library and feature access, parental controls, etc.)', Id: 'userpolicy' },
  { Name: 'User Configuration (preferred audio and subtitle languages, library order, etc.)', Id: 'userconfiguration' },
  { Name: 'User Data (favorites, watch and listening states, etc.)', Id: 'userdata' },
]);

export async function copyPlaybackData(database: UserDatabase, sourceId: string, targetId: string) {
  const table = tableDefinition('UserData'), columns = table.columns.filter(column => !column.generated);
  const changed = columns.filter(column => !table.primaryKey.includes(column.name));
  // Keep raw native values and target-only keys in SQL. No playback rows are
  // materialized in Node, including orphan-free multi-key item histories.
  await database.client.query(`INSERT INTO ${q(database.schemaName)}."UserData"
    (${columns.map(column => q(column.name)).join(', ')})
    SELECT ${columns.map(column => column.name === 'UserId' ? '$2::bytea' : q(column.name)).join(', ')}
    FROM ${q(database.schemaName)}."UserData" WHERE "UserId" = $1::bytea
    ON CONFLICT (${table.primaryKey.map(q).join(', ')}) DO UPDATE SET
    ${changed.map(column => `${q(column.name)} = EXCLUDED.${q(column.name)}`).join(', ')}`,
  [nativeTextBytes(sourceId), nativeTextBytes(targetId)]);
  await database.client.query(`INSERT INTO ${q(database.schemaName)}."CustomItemDisplayPreferences" ("UserId", "ItemId", "Client", "Key", "Value")
    SELECT $2::bytea, "ItemId", "Client", "Key", "Value" FROM ${q(database.schemaName)}."CustomItemDisplayPreferences"
    WHERE "UserId" = $1::bytea AND (("Client" = $3::bytea AND "Key" = $4::bytea) OR "Client" = $5::bytea)
    ON CONFLICT ("UserId", "ItemId", "Client", "Key") DO UPDATE SET "Value" = EXCLUDED."Value"`,
  [nativeTextBytes(sourceId), nativeTextBytes(targetId), nativeTextBytes(searchHistoryClient), nativeTextBytes(searchHistoryKey),
    nativeTextBytes(spokenClient)]);
}

export async function copyUserData({ store, users, displayPreferences, sessions, onError = () => {} }: UserDataCopyServices,
  sourceId: unknown, targetIds: readonly unknown[], options: Iterable<string>, check?: (account: UserSnapshot) => void
) {
  const source = nativeGuid(sourceId), targets = [...new Set(targetIds.map(nativeGuid))];
  const selected = new Set(options);
  const notifications: Array<{ target: string; data: UserDto; type: 'UserConfigurationUpdated' | 'UserPolicyUpdated'; preferences: EmbyPreferences }> = [];
  const copyPolicy = selected.has('userpolicy');
  const copyConfiguration = selected.has('userconfiguration');
  const copyData = selected.has('userdata');
  let failure: unknown, failed = false;
  const loadUser = async (database: UserDatabase, id: string) => {
    const user = await users.loadUser(database, id);
    if (!user) throw domainError(500, 'Object reference not set to an instance of an object.');
    return user;
  };
  const loadSource = async (database: UserDatabase): Promise<SourceSnapshot> => {
    const original = await loadUser(database, source);
    // Validate the entire reviewed list before starting the first copy.
    // Ordinary Emby requests retain their original per-recipient behaviour.
    if (check) {
      check(original);
      for (const id of targets) if (id !== source) check(await loadUser(database, id));
    }
    return { original, settings: copyConfiguration ? await displayPreferences.getUserSettings(source) : null };
  };
  const copyTargetData = async (database: UserDatabase, target: string, { original, settings }: SourceSnapshot) => {
    const recipient = await loadUser(database, target);
    if (!copyPolicy) check?.(recipient);
    if (copyConfiguration) {
      await users.updateConfiguration(target, original.Configuration, copyPolicy || !check ? undefined : { check });
      if (!settings) throw new TypeError('User settings are required when copying the user configuration.');
      await displayPreferences.updateUserSettings(target, settings);
      const preferences = await store.transaction(async database => {
        await copyHomeSections(database, source, target);
        const values = await readEmbyPreferences(database, source);
        await writeEmbyPreferences(database, target, values);
        return values;
      });
      const updated = await users.getUser(target);
      users.emit('UserUpdated', updated);
      notifications.push({ target, data: users.getUserDto(updated), type: 'UserConfigurationUpdated', preferences });
    }
    if (copyData) await store.transaction(database => copyPlaybackData(database, source, target));
  };
  try {
    if (copyPolicy) await store.serializeUserAdministration(async () => {
      const snapshot = await store.run(loadSource);
      for (const target of targets) {
        if (target === source) continue;
        const { original } = snapshot;
        const policy = { ...original.Policy };
        const lyricKind = permissionNames.indexOf('EnableLyricManagement');
        const lyricRow = original.Permissions?.find(row => row.Kind === lyricKind);
        if (lyricRow !== undefined) policy.EnableLyricManagement = Boolean(lyricRow.Value);
        await store.run(database => loadUser(database, target));
        // Disabling a user can wait for login and session cleanup. Those
        // operations must be able to acquire their own connection and write lock.
        await users.updatePolicy(target, policy, { editBlockedAccess: true, check,
          copiedSubtitlePermissions: subtitlePermissions(original.Permissions) });
        notifications.push({ target, data: users.getUserDto(await users.getUser(target)), type: 'UserPolicyUpdated',
          preferences: await store.run(database => readEmbyPreferences(database, target)) });
        if (copyConfiguration || copyData) {
          await store.serializeWrites(database => copyTargetData(database, target, snapshot));
        }
      }
    });
    else await store.serializeWrites(async database => {
      const snapshot = await loadSource(database);
      for (const target of targets) {
        if (target !== source) await copyTargetData(database, target, snapshot);
      }
    });
  } catch (error) { failure = error; failed = true; }
  // Network delivery cannot retain the database writer lock or reverse a
  // committed copy. Earlier successful targets still receive their updates.
  for (const { target, data, type, preferences } of notifications) try {
    const embyMessage = { type, data: embyUserFields(data, preferences) };
    await sessions.sendMessageToUserSessions([target], 'UserUpdated', data, { embyMessage });
  } catch (error) { try { onError(error); } catch {} }
  if (failed) throw failure;
}
