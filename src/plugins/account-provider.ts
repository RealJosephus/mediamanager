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

const authenticationPrefix = 'MediaManager.Authentication.';

export function isPluginAuthentication(id: unknown) {
  return typeof id === 'string' && id.toLowerCase().startsWith(authenticationPrefix.toLowerCase());
}

export function hostedAuthenticationProvider(plugin: string, value: object, admitted: () => boolean,
  invoke: (key: 'authenticate' | 'changePassword', args: unknown[]) => unknown) {
  const key = failureProperty(value, 'key'), name = failureProperty(value, 'name');
  if (typeof key !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/u.test(key) ||
      typeof name !== 'string' || !name.trim() || name.length > 128 || /[\x00-\x1f]/u.test(name) ||
      typeof failureProperty(value, 'authenticate') !== 'function' || typeof failureProperty(value, 'changePassword') !== 'function') {
    throw new TypeError('An authentication provider requires a key, a name, authenticate and changePassword.');
  }
  const operation = (method: 'authenticate' | 'changePassword') =>
    async (account: PluginAccountIdentity, password: string, signal?: AbortSignal) => {
      signal?.throwIfAborted();
      const identity = Object.freeze({ Id: account.Id, Username: account.Username });
      const result = await invoke(method, [identity, password, { signal }]);
      signal?.throwIfAborted();
      if (!admitted() || typeof result !== 'boolean') throw new Error('The authentication provider is unavailable.');
      return result;
    };
  return Object.freeze({ id: authenticationPrefix + plugin + '.' + key, name: name.trim(), admitted,
    authenticate: operation('authenticate'), changePassword: operation('changePassword') });
}

export type HostedAuthenticationProvider = ReturnType<typeof hostedAuthenticationProvider>;
