import { lowerInvariant } from '../core/identity.js';
import caseFoldExceptions from '../core/resources/invariant-case-fold.json' with { type: 'json' };
import { clrTrim } from '../metadata/whitespace.js';
import { domainError } from './native.js';
import type { ConfigurationValues } from '../core/configuration-contract.js';

const comparer = new Intl.Collator('en', { sensitivity: 'variant' });
const caseFoldMapping: Readonly<Record<string, string>> = caseFoldExceptions;
const caseKey = (value: string) => [...value].map(character => caseFoldMapping[character] ?? lowerInvariant(character)).join('');
const sameName = (left: string, right: string) => comparer.compare(caseKey(left), caseKey(right)) === 0;
const settingNames = ['ServerName', 'UICulture', 'MetadataCountryCode', 'PreferredMetadataLanguage'] as const;
type StartupConfiguration = Partial<Record<(typeof settingNames)[number], string | null>>;
type StartupUserUpdate = 'missing' | 'configured' | 'empty-password' | 'updated';

interface StartupUser {
  Id: string;
  Username: string;
  Password?: string | null;
}

interface StartupOptions<User extends StartupUser> {
  users: {
    initialize(): unknown;
    getFirstUser(): User | null | undefined | PromiseLike<User | null | undefined>;
    saveUserSnapshot(user: User): unknown;
    renameUser(id: string, previous: string, name: string): unknown;
    changePassword(id: string, password: string): unknown;
  };
  configuration: StartupConfiguration;
  configurationStore?: { updateServerValues(values: StartupConfiguration & { IsStartupWizardCompleted?: boolean }, check?: () => void): unknown };
  namedConfiguration?: {
    getCurrentConfiguration(key: 'network'): ConfigurationValues | null;
    saveConfiguration(key: 'network', values: ConfigurationValues): unknown;
  };
}

export class StartupService<User extends StartupUser> {
  declare readonly users: StartupOptions<User>['users'];
  declare readonly configurationStore: StartupOptions<User>['configurationStore'];
  declare readonly namedConfiguration: StartupOptions<User>['namedConfiguration'];
  declare readonly options: StartupOptions<User>;
  #pending = new Set<Promise<unknown>>();
  #userTail: Promise<unknown> = Promise.resolve();
  #closed = false;
  #closing?: Promise<void>;

  constructor(options: StartupOptions<User>) {
    if (!options.users || !options.configuration) throw new TypeError('Startup requires user and server configuration services.');
    Object.assign(this, { users: options.users, configurationStore: options.configurationStore, namedConfiguration: options.namedConfiguration, options });
  }

  #run<Result>(operation: () => Result | PromiseLike<Result>): Promise<Result> {
    if (this.#closed) return Promise.reject(domainError(503, 'Startup is closing.'));
    const pending = Promise.resolve().then(operation);
    this.#pending.add(pending);
    void pending.then(() => this.#pending.delete(pending), () => this.#pending.delete(pending));
    return pending;
  }

  #store() {
    if (!this.configurationStore) throw domainError(501, 'Native configuration storage is unavailable.');
    return this.configurationStore;
  }

  #currentConfiguration() {
    const configuration = this.options.configuration;
    return Object.fromEntries(settingNames
      .map(name => [name, Object.hasOwn(configuration, name) ? configuration[name]
        : name === 'ServerName' ? '' : name === 'UICulture' ? 'en-US' : name === 'MetadataCountryCode' ? 'US' : 'en']));
  }

  getConfiguration() {
    return this.#run(() => this.#currentConfiguration());
  }

  updateConfiguration(input: StartupConfiguration, check?: (current: StartupConfiguration) => void) {
    return this.#run(() => this.#store().updateServerValues(Object.fromEntries(settingNames
      .filter(name => Object.hasOwn(input, name)).map(name => [name, input[name] ?? ''])),
      check && (() => check(this.#currentConfiguration()))));
  }

  complete() {
    return this.#run(() => this.#store().updateServerValues({ IsStartupWizardCompleted: true }));
  }

  updateRemoteAccess(input: { EnableRemoteAccess?: boolean; EnableUPnP?: boolean }) {
    return this.#run(async () => {
      if (!this.namedConfiguration) throw domainError(501, 'Native configuration storage is unavailable.');
      const configuration = this.namedConfiguration.getCurrentConfiguration('network');
      if (configuration === null) throw new TypeError("Cannot set properties of null (setting 'EnableRemoteAccess')");
      if (input.EnableRemoteAccess !== undefined) configuration.EnableRemoteAccess = input.EnableRemoteAccess;
      if (input.EnableUPnP !== undefined) configuration.EnableUPnP = input.EnableUPnP;
      await this.namedConfiguration.saveConfiguration('network', configuration);
    });
  }

  getUser() {
    return this.#run(async () => {
      await this.users.initialize();
      const user = await this.users.getFirstUser();
      if (!user) throw new Error('No user exists after initialization.');
      return { Name: user.Username, Password: null };
    });
  }

  updateUser(input: { Name?: string | null; Password?: string | null }) {
    return this.#run(() => {
      const operation = this.#userTail.then(async (): Promise<StartupUserUpdate> => {
        const user = await this.users.getFirstUser();
        if (!user) return 'missing';
        if (user.Password != null && user.Password !== '') return 'configured';
        if (input.Password == null || clrTrim(input.Password) === '') return 'empty-password';
        await this.users.saveUserSnapshot(user);
        if (input.Name != null && !sameName(input.Name, user.Username)) await this.users.renameUser(user.Id, user.Username, input.Name);
        if (input.Password !== '') await this.users.changePassword(user.Id, input.Password);
        return 'updated';
      });
      this.#userTail = operation.catch(() => {});
      return operation;
    });
  }

  close() {
    this.#closed = true;
    return this.#closing ??= Promise.allSettled([...this.#pending]).then(() => {});
  }
}
