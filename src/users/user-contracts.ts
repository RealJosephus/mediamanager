import type { NativeRowChanges, PostgresStore, PostgresTableReader, PostgresTransactionOptions, RowValueLists } from '../database/query-contracts.js';
import type { PostgresClient, PostgresRuntimeTables } from '../database/postgres-contracts.js';
import type { DeviceTables } from './device-contracts.js';
import type { UserAccessSchedule, UserConfiguration, UserPolicy } from './native.js';
import type { PlaybackPreferences } from './emby-preferences.js';

export interface UserRow {
  Id: string;
  AudioLanguagePreference: string | null;
  AuthenticationProviderId: string;
  CastReceiverId: string | null;
  DisplayCollectionsView: boolean;
  DisplayMissingEpisodes: boolean;
  EnableAutoLogin: boolean;
  EnableLocalPassword: boolean;
  EnableNextEpisodeAutoPlay: boolean;
  EnableUserPreferenceAccess: boolean;
  HidePlayedInLatest: boolean;
  InternalId: bigint;
  InvalidLoginAttemptCount: number;
  LastActivityDate: string | null;
  LastLoginDate: string | null;
  LoginAttemptsBeforeLockout: number | null;
  MaxActiveSessions: number;
  MaxParentalRatingScore: number | null;
  MaxParentalRatingSubScore: number | null;
  MustUpdatePassword: boolean;
  NormalizedUsername: string;
  Password: string | null;
  PasswordResetProviderId: string;
  PlayDefaultAudioTrack: boolean;
  RememberAudioSelections: boolean;
  RememberSubtitleSelections: boolean;
  RemoteClientBitrateLimit: number | null;
  RowVersion: bigint;
  SubtitleLanguagePreference: string | null;
  SubtitleMode: number;
  SyncPlayAccess: number;
  Username: string;
}

interface UserSettingRow {
  Id: number;
  Kind: number;
  RowVersion: bigint;
  UserId: string;
}

export interface PermissionRow extends UserSettingRow {
  Value: boolean;
}

interface PreferenceRow extends UserSettingRow {
  Value: string;
}

interface AccessScheduleRow extends UserAccessSchedule {
  Id: number;
  UserId: string;
  DayOfWeek: number;
}

export interface UserImageRow {
  Id: number;
  UserId: string | null;
  Path: string;
  LastModified: string;
}

export interface DisplayPreferenceIdentity {
  UserId: string;
  ItemId: string;
  Client: string;
}

interface DisplayPreferenceRow extends DisplayPreferenceIdentity {
  Id: number;
  ChromecastVersion: number;
  DashboardTheme: string | null;
  EnableNextVideoInfoOverlay: boolean;
  IndexBy: number | null;
  ScrollDirection: number;
  ShowBackdrop: boolean;
  ShowSidebar: boolean;
  SkipBackwardLength: number;
  SkipForwardLength: number;
  TvHome: string | null;
}

interface ItemDisplayPreferenceRow extends DisplayPreferenceIdentity {
  Id: number;
  IndexBy: number | null;
  RememberIndexing: boolean;
  RememberSorting: boolean;
  SortBy: string;
  SortOrder: number;
  ViewType: number;
}

export interface CustomDisplayPreferenceRow extends DisplayPreferenceIdentity {
  Id: number;
  Key: string;
  Value: string | null;
}

interface HomeSectionRow {
  Id: number;
  DisplayPreferencesId: number;
  Order: number;
  Type: number;
}

export interface DisplayPreferenceTables {
  DisplayPreferences: DisplayPreferenceRow;
  ItemDisplayPreferences: ItemDisplayPreferenceRow;
  CustomItemDisplayPreferences: CustomDisplayPreferenceRow;
  HomeSection: HomeSectionRow;
}

export interface UserRelations {
  Permissions: PermissionRow[];
  Preferences: PreferenceRow[];
  AccessSchedules: AccessScheduleRow[];
  ProfileImage: UserImageRow | null;
}

export interface UserSnapshot extends UserRow, UserRelations {
  Policy: UserPolicy;
  Configuration: UserConfiguration;
  playbackPreferences?: PlaybackPreferences;
}

interface UserRepositoryTables extends DeviceTables, DisplayPreferenceTables {
  Users: UserRow;
  Permissions: PermissionRow;
  Preferences: PreferenceRow;
  AccessSchedules: AccessScheduleRow;
  ImageInfos: UserImageRow;
}

declare module '../database/postgres-contracts.js' {
  interface PostgresRuntimeTables extends UserRepositoryTables {}
}

export interface UserDatabase extends PostgresTableReader<Pick<PostgresRuntimeTables, keyof UserRepositoryTables>> {
  readonly client: Pick<PostgresClient, 'query'>;
  readonly schemaName: string;
  transaction<Result>(
    operation: (database: UserDatabase) => Result | PromiseLike<Result>, options?: PostgresTransactionOptions
  ): Promise<Result>;
  relationRowsInInsertionOrder(table: 'Users', options: { limit: number }): Promise<{ rows: UserRow[] }>;
  insert<Table extends keyof UserRepositoryTables>(
    table: Table, values: NativeRowChanges<UserRepositoryTables[Table]>
  ): Promise<UserRepositoryTables[Table]>;
  insertBatch<Table extends keyof UserRepositoryTables>(
    table: Table, values: readonly NativeRowChanges<UserRepositoryTables[Table]>[]
  ): Promise<unknown>;
  update<Table extends keyof UserRepositoryTables>(
    table: Table, keys: Partial<UserRepositoryTables[Table]>, values: NativeRowChanges<UserRepositoryTables[Table]>,
    options?: { rowVersion?: bigint | number }
  ): Promise<bigint>;
  delete<Table extends keyof UserRepositoryTables>(table: Table, keys: Partial<UserRepositoryTables[Table]>): Promise<bigint>;
  deleteWhere<Table extends keyof UserRepositoryTables>(
    table: Table, where: Partial<UserRepositoryTables[Table]>, options?: { whereIn?: RowValueLists<UserRepositoryTables[Table]> }
  ): Promise<bigint>;
}

export interface UserStore extends PostgresStore<UserDatabase> {
  serializeUserAdministration<Result>(operation: () => Result | PromiseLike<Result>): Promise<Result>;
}
