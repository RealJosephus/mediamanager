import { EventEmitter } from 'node:events';
import { nativeDate, nativeGuid, wireGuid } from '../users/native.js';
import { quoteIdentifier } from '../database/model.js';
import { nativeTextBytes } from '../database/native-text.js';
import type { Localization } from '../core/i18n.js';
import type { DomainStore } from '../database/domain-store.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { SessionAuthentication, SessionInfo, SessionPlaybackEvent } from '../sessions/session-contracts.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { PackageEvent } from '../plugins/repository.js';

const emptyUserId = '00000000000000000000000000000000';
const userMessages = {
  UserCreated: 'UserCreatedWithName',
  UserDeleted: 'UserDeletedWithName',
  UserPasswordChanged: 'UserPasswordChangedWithName',
  UserLockedOut: 'UserLockedOutWithName',
};
const themeExtras: readonly (string | number | null | undefined)[] = ['ThemeSong', 'ThemeVideo', 8, 9];

type ActivityDatabase = Pick<PostgresDatabase, 'client' | 'schemaName' | 'insert'>;
type ActivityStore = PostgresStore<ActivityDatabase> & Pick<DomainStore<PostgresDatabase>, 'runDetached'>;
interface ActivityLogOptions {
  store: ActivityStore;
  localization: Pick<Localization, 'format'>;
  onError?(error: unknown): unknown;
  clock?: () => Date;
}
interface ActivityEntry {
  Name: string;
  Type: string;
  UserId?: string | null;
  ItemId?: string | null;
  Overview?: string | null;
  ShortOverview?: string | null;
  LogSeverity?: number | bigint | null;
}
type UserActivity = Pick<UserSnapshot, 'Id' | 'Username'>;
interface AuthenticationActivity {
  User: { Id: string; Name: string };
  SessionInfo?: Pick<SessionInfo, 'RemoteEndPoint'> | null;
}
type PlaybackActivity = Pick<SessionPlaybackEvent, 'Item' | 'Users' | 'MediaInfo' | 'DeviceName'>;

/** Owns committed activity writes and their post-commit notifications. */
export class ActivityLogManager extends EventEmitter<{ EntryCreated: [entry: object] }> {
  #pending = new Set<Promise<unknown>>();
  #closing = false;
  #closePromise: Promise<void> | undefined;
  declare store: ActivityStore;
  declare localization: Pick<Localization, 'format'>;
  declare onError: (error: unknown) => unknown;
  declare clock: () => Date;

  constructor({ store, localization, onError = () => {}, clock = () => new Date() }: ActivityLogOptions) {
    super();
    Object.assign(this, { store, localization, onError, clock });
  }

  create(entry: ActivityEntry) {
    if (this.#closing) return Promise.reject(Object.assign(new Error('Activity logging is closing.'), { code: 'closed', status: 503 }));
    const values = { Name: entry.Name, Type: entry.Type, UserId: nativeGuid(entry.UserId ?? emptyUserId),
      ItemId: entry.ItemId ?? null, Overview: entry.Overview ?? null, ShortOverview: entry.ShortOverview ?? null,
      DateCreated: nativeDate(this.clock()), LogSeverity: entry.LogSeverity ?? 2, RowVersion: 0n };
    const pending = Promise.resolve().then(async () => {
      const stored = await this.store.run(database => database.insert('ActivityLogs', values));
      // An observer may fail after the database commit. Keep that prefix and
      // let the direct caller apply its own best-effort activity policy.
      this.emit('EntryCreated', stored);
      return stored;
    });
    this.#pending.add(pending);
    const release = () => this.#pending.delete(pending);
    void pending.then(release, release);
    return pending;
  }

  async #record(entry: () => ActivityEntry) {
    try { await this.create(entry()); }
    catch (error) {
      // The designated EventManager awaits each logger, reports its failure,
      // and continues the original user/authentication operation.
      try { void Promise.resolve(this.onError(error)).catch(() => {}); }
      catch { /* Error reporting cannot replace the business result. */ }
    }
  }

  userEvent(type: keyof typeof userMessages, user: UserActivity | null) {
    return this.#record(() => {
      if (user == null) throw new TypeError(`Cannot read properties of ${user} (reading 'Username')`);
      return { Name: this.localization.format(userMessages[type], [user.Username]), Type: type,
        UserId: type === 'UserDeleted' ? emptyUserId : user.Id, LogSeverity: type === 'UserLockedOut' ? 4 : 2 };
    });
  }

  packageEvent(event: PackageEvent) {
    if (event.type === 'PackageInstalling' || event.type === 'PackageInstallationCancelled') return;
    if (event.type === 'PackageUninstalled') {
      return this.#record(() => ({ Type: 'PluginUninstalled',
        Name: this.localization.format('PluginUninstalledWithName', [event.data.Name]) }));
    }
    const updated = event.type === 'PluginUpdateInstalled', failed = event.type === 'PackageInstallationFailed';
    const resource = updated ? 'PluginUpdatedWithName' : failed ? 'NameInstallFailed' : 'PluginInstalledWithName';
    const data = event.data;
    return this.#record(() => ({
      Type: updated ? 'PluginUpdateInstalled' : failed ? 'InstallationFailed' : 'PluginInstalled',
      Name: this.localization.format(resource, [data.Name]),
      ShortOverview: this.localization.format('VersionNumber', [data.Version]),
      // Activation errors may contain local paths or repository credentials.
      ...(updated && { Overview: data.Changelog }),
    }));
  }

  authenticationSucceeded(result: AuthenticationActivity) {
    return this.#record(() => ({ Name: this.localization.format('AuthenticationSucceededWithUserName', [result.User.Name]),
      Type: 'AuthenticationSucceeded', UserId: result.User.Id,
      ShortOverview: this.localization.format('LabelIpAddressValue', [result.SessionInfo?.RemoteEndPoint ?? '']) }));
  }

  authenticationFailed(username: unknown, remoteEndPoint?: string | null) {
    return this.#record(() => ({ Name: this.localization.format('FailedLoginAttemptWithUserName', [username]),
      Type: 'AuthenticationFailed', UserId: emptyUserId, LogSeverity: 4,
      ShortOverview: this.localization.format('LabelIpAddressValue', [remoteEndPoint ?? '']) }));
  }

  sessionEvent(type: 'SessionStarted' | 'SessionEnded', session: Pick<SessionInfo, 'UserName' | 'DeviceName' | 'UserId' | 'RemoteEndPoint'>) {
    if (session.UserName == null || session.UserName === '') return Promise.resolve();
    return this.#record(() => ({ Name: this.localization.format(type === 'SessionStarted'
      ? 'UserOnlineFromDevice' : 'UserOfflineFromDevice', [session.UserName, session.DeviceName]),
      Type: type, UserId: session.UserId,
      ShortOverview: this.localization.format('LabelIpAddressValue', [session.RemoteEndPoint ?? '']) }));
  }

  playbackEvent(phase: 'start' | 'stop', event: PlaybackActivity) {
    if (!event.MediaInfo || !event.Users?.length || themeExtras.includes(event.Item?.ExtraType)) return Promise.resolve();
    const media: Readonly<Record<string, unknown>> = Object(event.MediaInfo);
    const mediaType = media.MediaType;
    const type = mediaType === 'Audio' || mediaType === 2 ? 'AudioPlayback'
      : mediaType === 'Video' || mediaType === 1 ? 'VideoPlayback' : null;
    if (phase === 'stop' && type === null) return Promise.resolve();
    return this.#record(() => {
      let name = media.Name ?? '';
      if (media.SeriesName != null && media.SeriesName !== '') name = `${media.SeriesName} - ${name}`;
      if (media.Artists != null) {
        const artists: Readonly<{ length?: unknown; [index: number]: unknown }> = Object(media.Artists);
        if (artists.length) name = `${artists[0] ?? ''} - ${name}`;
      }
      const user = event.Users[0];
      return { Name: this.localization.format(phase === 'stop'
        ? 'UserStoppedPlayingItemWithValues' : 'UserStartedPlayingItemWithValues', [user.Username, name, event.DeviceName]),
        Type: phase === 'stop' ? `${type}Stopped` : type ?? 'Playback', UserId: user.Id,
        ItemId: event.Item ? wireGuid(event.Item.Id) : null };
    });
  }

  downloading(user: UserActivity, item: { Id: string; Name?: string | null }, auth: Pick<SessionAuthentication, 'UserId' | 'Client' | 'Device'>) {
    return this.#record(() => ({ Name: this.localization.format('UserDownloadingItemWithValues', [user.Username, item.Name]),
      Type: 'UserDownloadingContent', UserId: auth.UserId ?? user.Id, ItemId: wireGuid(item.Id),
      ShortOverview: `App: ${auth.Client ?? ''}, Device: ${auth.Device ?? ''}` }));
  }

  cleanThrough(cutoff?: Date) {
    if (this.#closing) return Promise.reject(Object.assign(new Error('Activity logging is closing.'), { code: 'closed', status: 503 }));
    const value = nativeTextBytes(nativeDate(cutoff));
    const pending = this.store.runDetached(() => this.store.transaction(database => database.client.query(
      `DELETE FROM ${quoteIdentifier(database.schemaName)}."ActivityLogs" WHERE "DateCreated" <= $1`, [value])));
    this.#pending.add(pending);
    const release = () => this.#pending.delete(pending);
    void pending.then(release, release);
    return pending;
  }

  close() {
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    return this.#closePromise = (async () => {
      while (this.#pending.size) await Promise.allSettled([...this.#pending]);
      this.removeAllListeners();
    })();
  }
}
