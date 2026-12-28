import { LiveTvConfigurationStore } from '../core/live-tv-configuration-store.js';
import type { UserService } from '../users/user-service.js';
import type { GuideClock } from './live-tv-guide-channel.js';

type LiveTvServiceOptions = NonNullable<ConstructorParameters<typeof LiveTvConfigurationStore>[0]> & {
  users?: Pick<UserService, 'getLiveTvUserIds'>;
  now?: GuideClock;
};

export class LiveTvService extends LiveTvConfigurationStore {
  declare readonly users: LiveTvServiceOptions['users'];
  declare readonly now: GuideClock;

  constructor({ users, now = () => new Date(), ...configuration }: LiveTvServiceOptions = {}) {
    super(configuration);
    Object.assign(this, { users, now });
  }

  async getInfo() {
    const configuration = await this.getConfiguration();
    return {
      Services: [{ Name: 'Emby', Status: 'Ok', HasUpdateAvailable: false, IsVisible: false, Tuners: [] }],
      IsEnabled: true,
      EnabledUsers: configuration!.TunerHosts!.length ? await this.users!.getLiveTvUserIds() : [],
    };
  }

  async isEnabledForUser(user: { Policy?: { EnableLiveTvAccess?: boolean } | null } | null | undefined,
    configuration: Pick<LiveTvConfigurationStore, 'getConfiguration'> = this) {
    if (!user) throw new TypeError('A user is required.');
    if (!user.Policy) throw new TypeError('Live TV requires an authoritative user policy.');
    return user.Policy.EnableLiveTvAccess === true && (await configuration.getConfiguration())!.TunerHosts!.length > 0;
  }

  async getGuideInfo() {
    const configuration = await this.getConfiguration();
    const days = Math.max(1, Math.min(14, configuration!.GuideDays ?? 7));
    const start = new Date(this.now());
    return { StartDate: start.toISOString(), EndDate: new Date(start.getTime() + days * 86400000).toISOString() };
  }
}
