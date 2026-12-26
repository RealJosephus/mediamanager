import { failureProperty } from '../core/operation-failure.js';

/** Only explicitly assigned, existing accounts reach an authentication extension. */
export interface PluginAccountIdentity {
  readonly Id: string;
  readonly Username: string;
}

export interface PluginAuthenticationProvider {
  /** Stable package-local key, independent of the display name. */
  readonly key: string;
  readonly name: string;
  authenticate(account: PluginAccountIdentity, password: string, options: { signal: AbortSignal }): boolean | PromiseLike<boolean>;
  changePassword(account: PluginAccountIdentity, password: string, options: { signal: AbortSignal }): boolean | PromiseLike<boolean>;
}

export type PluginPasswordResetAction =
  | { Action: 'ContactAdmin' | 'InNetworkRequired' }
  | { Action: 'PinCode'; PinFile?: string };

export interface PluginPasswordResetProvider {
  readonly key: string;
  readonly name: string;
  start(account: PluginAccountIdentity, options: { signal: AbortSignal }): PluginPasswordResetAction | PromiseLike<PluginPasswordResetAction>;
  /** Called only for a host-issued PIN and only on this account's selected provider. */
  deliver?(account: PluginAccountIdentity, code: { readonly Pin: string; readonly ExpirationDate: string },
    options: { signal: AbortSignal }): boolean | PromiseLike<boolean>;
}

const authenticationPrefix = 'MediaManager.Authentication.';
const resetPrefix = 'MediaManager.PasswordReset.';

export function isPluginAuthentication(id: unknown) {
  return typeof id === 'string' && id.toLowerCase().startsWith(authenticationPrefix.toLowerCase());
}

export function isPluginPasswordReset(id: unknown) {
  return typeof id === 'string' && id.toLowerCase().startsWith(resetPrefix.toLowerCase());
}

function providerIdentity(value: object, label: string) {
  const key = failureProperty(value, 'key'), name = failureProperty(value, 'name');
  if (typeof key !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/u.test(key) ||
      typeof name !== 'string' || !name.trim() || name.length > 128 || /[\x00-\x1f]/u.test(name)) {
    throw new TypeError('Invalid ' + label + ' provider identity.');
  }
  return { key, name: name.trim() };
}

function identity(account: PluginAccountIdentity) {
  return Object.freeze({ Id: account.Id, Username: account.Username });
}

export function hostedAuthenticationProvider(plugin: string, value: object, admitted: () => boolean,
  invoke: (key: 'authenticate' | 'changePassword', args: unknown[]) => unknown) {
  const { key, name } = providerIdentity(value, 'authentication');
  if (typeof failureProperty(value, 'authenticate') !== 'function' || typeof failureProperty(value, 'changePassword') !== 'function') {
    throw new TypeError('An authentication provider requires a key, a name, authenticate and changePassword.');
  }
  const operation = (method: 'authenticate' | 'changePassword') =>
    async (account: PluginAccountIdentity, password: string, signal?: AbortSignal) => {
      signal?.throwIfAborted();
      const result = await invoke(method, [identity(account), password, { signal }]);
      signal?.throwIfAborted();
      if (!admitted() || typeof result !== 'boolean') throw new Error('The authentication provider is unavailable.');
      return result;
    };
  return Object.freeze({ id: authenticationPrefix + plugin + '.' + key, name, admitted,
    authenticate: operation('authenticate'), changePassword: operation('changePassword') });
}

export type HostedAuthenticationProvider = ReturnType<typeof hostedAuthenticationProvider>;

export function hostedPasswordResetProvider(plugin: string, value: object, admitted: () => boolean,
  invoke: (key: 'start' | 'deliver', args: unknown[]) => unknown) {
  const { key, name } = providerIdentity(value, 'password reset');
  const deliver = failureProperty(value, 'deliver');
  if (typeof failureProperty(value, 'start') !== 'function' || (deliver !== undefined && typeof deliver !== 'function')) {
    throw new TypeError('A password reset provider requires start and an optional delivery function.');
  }
  const unavailable = () => new Error('The password reset provider is unavailable.');
  return Object.freeze({
    id: resetPrefix + plugin + '.' + key, name, admitted,
    async start(account: PluginAccountIdentity, signal?: AbortSignal): Promise<PluginPasswordResetAction> {
      signal?.throwIfAborted();
      const result = await invoke('start', [identity(account), { signal }]);
      signal?.throwIfAborted();
      if (!admitted()) throw unavailable();
      const Action = failureProperty(result, 'Action');
      if (Action === 'ContactAdmin' || Action === 'InNetworkRequired') return { Action };
      if (Action !== 'PinCode') throw unavailable();
      const target = failureProperty(result, 'PinFile');
      if (target === undefined) return { Action };
      if (typeof target !== 'string' || target.length > 4096 || !/^https:\/\//iu.test(target) ||
          /[\x00-\x20\\]/u.test(target)) throw unavailable();
      const portal = new URL(target);
      if (portal.protocol !== 'https:' || portal.username || portal.password) throw unavailable();
      return { Action, PinFile: portal.href };
    },
    async deliver(account: PluginAccountIdentity, Pin: string, ExpirationDate: string, signal?: AbortSignal) {
      signal?.throwIfAborted();
      if (!admitted()) throw unavailable();
      if (!deliver) return;
      const result = await invoke('deliver', [identity(account), Object.freeze({ Pin, ExpirationDate }), { signal }]);
      signal?.throwIfAborted();
      if (result !== true || !admitted()) throw unavailable();
    },
  });
}

export type HostedPasswordResetProvider = ReturnType<typeof hostedPasswordResetProvider>;
