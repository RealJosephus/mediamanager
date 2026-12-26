import path from 'node:path';
import * as fs from 'node:fs/promises';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isPluginAuthentication, isPluginPasswordReset, type HostedPasswordResetProvider } from '../plugins/account-provider.js';
import { md5Guid } from '../core/identity.js';
import { tokenizeJson } from '../core/json-tokens.js';
import { parseJsonDateTime } from '../http/json-date-time.js';
import { epochTicks } from '../syncplay/time.js';
import { clrTrim } from '../metadata/whitespace.js';
import { PASSWORD_RESET_PROVIDER, domainError, equalsIgnoreCase, upperInvariant, wireDate } from './native.js';
import { failureProperty } from '../core/operation-failure.js';

interface ResetUser {
  Id: string;
  Username: string;
  RowVersion?: bigint;
  AuthenticationProviderId?: string | null;
  PasswordResetProviderId?: string | null;
}

interface ResetUsers<User extends ResetUser> {
  getUserByName(username: string | null): Promise<User | null | undefined>;
  changePassword(userId: string, password: string, options?: { check: (current: ResetUser) => void; signal?: AbortSignal }): unknown;
  saveUserSnapshot(user: NoInfer<User>): unknown;
}

interface ResetDocument {
  AccountRevision?: string;
  ExpirationDate: { ticks: bigint };
  Pin: string | null;
  UserName: string | null;
  PinFile: string | null;
}

interface ResetStartResult {
  Action: string;
  PinFile?: string | null;
  PinExpirationDate?: string | null;
}

interface ResetRedemption {
  Success: boolean;
  UsersReset: string[];
}

interface ResetProvider<User extends ResetUser> {
  id: string;
  enabled?: boolean;
  start(user: User | null | undefined, enteredUsername: string, isInNetwork: boolean): ResetStartResult | PromiseLike<ResetStartResult>;
  redeem(pin: string): ResetRedemption | PromiseLike<ResetRedemption>;
}

interface DefaultResetOptions<User extends ResetUser> {
  users: ResetUsers<User>;
  programDataPath?: string | null;
  now?: () => Date;
  extensions?: () => readonly HostedPasswordResetProvider[];
  revokeSessions?: (userId: string) => unknown;
}

// Ordinary reset documents keep Jellyfin's original shape. Accounts using
// an extension bind the code to both policy selections and the account revision.
function accountRevision(user: ResetUser) {
  if (!isPluginAuthentication(user.AuthenticationProviderId) && !isPluginPasswordReset(user.PasswordResetProviderId)) return;
  return createHash('sha256').update(JSON.stringify([user.Id, user.Username, user.RowVersion?.toString(),
    user.AuthenticationProviderId, user.PasswordResetProviderId])).digest('hex');
}

function providerFailure() { return domainError(503, 'The password reset provider is unavailable.'); }

const prefix = 'passwordreset';
const currentTicks = (now: () => Date) => epochTicks + BigInt(now().getTime()) * 10000n;

async function physicalPath(filename: string, { missing = false } = {}) {
  let current = path.resolve(filename);
  while (true) {
    try {
      const entry = await fs.lstat(current);
      if (entry.isSymbolicLink()) throw domainError(409, 'Password reset storage traverses a link or junction.');
      const actual = await fs.realpath(current);
      if (path.relative(path.toNamespacedPath(current), path.toNamespacedPath(actual)) !== '') {
        throw domainError(409, 'Password reset storage traverses a link or junction.');
      }
      return;
    } catch (error) {
      if (failureProperty(error, 'code') !== 'ENOENT' || !missing) throw error;
      const parent = path.dirname(current); if (parent === current) throw error; current = parent;
    }
  }
}

function readResetFile(bytes: Uint8Array): ResetDocument {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  JSON.parse(text);
  const root = tokenizeJson(text);
  if (root.value === null && !root.properties) throw domainError(404, 'The password reset document is null.');
  if (!root.properties) throw new TypeError('Invalid password reset document.');
  const result: ResetDocument = { ExpirationDate: { ticks: 0n }, Pin: null, UserName: null, PinFile: null };
  for (const [name, node] of root.properties) {
    if (name === 'AccountRevision') {
      if (typeof node.value !== 'string' || !/^[0-9a-f]{64}$/u.test(node.value)) throw new TypeError('Invalid password reset revision.');
      result.AccountRevision = node.value;
    } else if (name === 'ExpirationDate') result.ExpirationDate = parseJsonDateTime(node.value);
    else if (name === 'Pin' || name === 'UserName' || name === 'PinFile') {
      if (node.properties || node.items || node.value !== null && typeof node.value !== 'string') throw new TypeError(`Invalid password reset ${name}.`);
      if (typeof node.value === 'string' && !node.value.isWellFormed()) throw new TypeError(`Invalid password reset ${name}.`);
      result[name] = node.value;
    }
  }
  return result;
}

async function deleteResetFile(filename: string) {
  try {
    await physicalPath(filename);
    if (process.platform === 'win32' && !((await fs.stat(filename)).mode & 0o200)) {
      throw Object.assign(new Error('The password reset file is read-only.'), { code: 'EPERM' });
    }
    await fs.unlink(filename);
  } catch (error) {
    if (failureProperty(error, 'code') !== 'ENOENT') throw error;
  }
}

export class DefaultPasswordResetProvider<User extends ResetUser> implements ResetProvider<User> {
  declare readonly users: ResetUsers<User>;
  declare readonly programDataPath: DefaultResetOptions<User>['programDataPath'];
  declare readonly now: () => Date;
  declare readonly extensions: () => readonly HostedPasswordResetProvider[];
  declare readonly revokeSessions: DefaultResetOptions<User>['revokeSessions'];
  id = PASSWORD_RESET_PROVIDER;
  name = 'Default Password Reset Provider';
  enabled = true;

  constructor({ users, programDataPath, now = () => new Date(), extensions = () => [], revokeSessions }: DefaultResetOptions<User>) {
    this.extensions = extensions;
    this.revokeSessions = revokeSessions;
    if (programDataPath != null && !path.isAbsolute(programDataPath)) throw new TypeError('Password reset storage requires an absolute instance data path.');
    Object.assign(this, { users, programDataPath, now });
  }

  #root() {
    if (!this.programDataPath) throw domainError(501, 'Password reset storage is unavailable.');
    return this.programDataPath;
  }

  provider(user: ResetUser) {
    const id = user.PasswordResetProviderId;
    return typeof id === 'string' ? this.extensions().find(entry => entry.admitted() && equalsIgnoreCase(entry.id, id)) : undefined;
  }

  async start(user: User | null | undefined, enteredUsername: string, isInNetwork: boolean,
    provider?: HostedPasswordResetProvider, signal?: AbortSignal): Promise<ResetStartResult> {
    const expiration = wireDate(new Date(this.now().getTime() + 30 * 60_000).toISOString())!;
    const root = this.#root();
    const filename = path.join(root, prefix + md5Guid(upperInvariant(enteredUsername)) + '.json');
    if (user && isInNetwork) {
      const revision = accountRevision(user);
      const pin = Array.from(randomBytes(revision ? 16 : 4), value => value.toString(16).padStart(2, '0').toUpperCase()).join('-');
      if (isPluginPasswordReset(user.PasswordResetProviderId) && !provider) throw providerFailure();
      await physicalPath(filename, { missing: true });
      try {
        const existing = await fs.stat(filename);
        if (existing.isDirectory()) throw Object.assign(new Error('Target password reset path is a directory.'), { code: 'EISDIR' });
        if (!(existing.mode & 0o200)) throw Object.assign(new Error('The password reset file is read-only.'), { code: 'EACCES' });
      } catch (error) {
        if (failureProperty(error, 'code') !== 'ENOENT') throw error;
      }
      const payload = JSON.stringify({ Pin: pin, UserName: user.Username, PinFile: filename, ExpirationDate: expiration,
        AccountRevision: revision });
      const temporary = path.join(root, `.${prefix}-${randomUUID()}.tmp`);
      let created = false;
      try {
        await fs.writeFile(temporary, payload, { flag: 'wx', mode: 0o600 });
        created = true;
        if (provider) {
          try { await provider.deliver(user, pin, expiration, signal); }
          catch { throw providerFailure(); }
          if (provider !== this.provider(user)) throw providerFailure();
        }
        signal?.throwIfAborted();
        await fs.rename(temporary, filename);
        created = false;
      } finally {
        if (created) await fs.rm(temporary, { force: true }).catch(() => {});
      }
    }
    return { Action: 'PinCode', PinFile: filename, PinExpirationDate: expiration };
  }

  async redeem(pin: string, signal?: AbortSignal): Promise<ResetRedemption> {
    const root = this.#root(), usersReset: string[] = [];
    const expectedPinBytes = Buffer.from(pin.replaceAll('-', ''), 'utf8');
    await physicalPath(root);
    const directory = await fs.opendir(root);
    for await (const entry of directory) {
      const name = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
      if (!name.startsWith(prefix) || entry.isDirectory()) continue;
      const filename = path.join(root, entry.name);
      let bytes;
      try {
        await physicalPath(filename);
        if (!(await fs.stat(filename)).isFile()) continue;
        bytes = await fs.readFile(filename);
      } catch (error) {
        if (failureProperty(error, 'code') === 'ENOENT') continue;
        throw error;
      }
      const reset = readResetFile(bytes);
      if (reset.ExpirationDate.ticks < currentTicks(this.now)) {
        await deleteResetFile(filename);
      } else {
        if (reset.Pin === null) throw new TypeError("Cannot read properties of null (reading 'replaceAll')");
        const storedPinBytes = Buffer.from(reset.Pin.replaceAll('-', ''), 'utf8');
        if (storedPinBytes.length === expectedPinBytes.length && timingSafeEqual(storedPinBytes, expectedPinBytes)) {
          const user = await this.users.getUserByName(reset.UserName);
          if (!user) throw domainError(404, `User with a username of ${reset.UserName} not found`);
          const provider = this.provider(user);
          const check = (current: ResetUser) => {
            if (current.Id !== user.Id || accountRevision(current) !== reset.AccountRevision ||
                isPluginPasswordReset(current.PasswordResetProviderId) && (!provider || provider !== this.provider(current))) {
              throw domainError(404, 'The password reset request is no longer valid.');
            }
          };
          check(user);
          await this.users.changePassword(user.Id, pin, { check, signal });
          if (reset.AccountRevision) await this.revokeSessions?.(user.Id);
          usersReset.push(user.Username);
          await deleteResetFile(filename);
        }
      }
    }
    if (!usersReset.length) throw Object.assign(domainError(404, `No Users found with a password reset request matching pin ${pin}`),
      { code: 'reset-pin-not-found' });
    return { Success: true, UsersReset: usersReset };
  }
}

export class PasswordResetService<User extends ResetUser> {
  readonly users: ResetUsers<User>;
  readonly defaultProvider: DefaultPasswordResetProvider<User>;
  readonly providers: ResetProvider<User>[];
  #pending = new Set<Promise<unknown>>();
  #closed = false;
  #closing?: Promise<void>;

  constructor({ users, programDataPath, providers = [], now, extensions, revokeSessions }: Partial<DefaultResetOptions<User>> & {
    providers?: readonly ResetProvider<User>[];
  } = {}) {
    if (!users) throw new TypeError('Password reset requires a user service.');
    this.users = users;
    this.defaultProvider = new DefaultPasswordResetProvider({ users, programDataPath, now, extensions, revokeSessions });
    this.providers = [this.defaultProvider, ...providers];
    for (const provider of this.providers) {
      if (typeof provider.id !== 'string' || typeof provider.start !== 'function' || typeof provider.redeem !== 'function') {
        throw new TypeError('Password reset providers require identity, start and redemption.');
      }
    }
  }

  #run<Result>(operation: () => Result | PromiseLike<Result>): Promise<Result> {
    if (this.#closed) return Promise.reject(domainError(503, 'Password reset is closed.'));
    const pending = Promise.resolve().then(operation).catch((error: unknown) => {
      if (failureProperty(error, 'code') === 'ENOENT') Object.assign(Object(error), { statusCode: 404, status: 404 });
      throw error;
    });
    this.#pending.add(pending);
    void pending.then(() => this.#pending.delete(pending), () => this.#pending.delete(pending));
    return pending;
  }

  available() {
    return this.defaultProvider.extensions().filter(provider => provider.admitted())
      .map(({ id: Id, name: Name }) => ({ Id, Name })).sort((a, b) => a.Name.localeCompare(b.Name) || a.Id.localeCompare(b.Id));
  }

  start(enteredUsername: string, isInNetwork: boolean, signal?: AbortSignal): Promise<ResetStartResult> {
    return this.#run(async () => {
      const user = clrTrim(enteredUsername) === '' ? null : await this.users.getUserByName(enteredUsername);
      if (user && isPluginPasswordReset(user.PasswordResetProviderId)) {
        if (!isInNetwork) return this.defaultProvider.start(null, enteredUsername, false);
        const selected = this.defaultProvider.provider(user);
        if (!selected) return { Action: 'ContactAdmin' };
        let result;
        try { result = await selected.start(user, signal); }
        catch { throw providerFailure(); }
        if (result.Action !== 'PinCode' || result.PinFile) return result;
        const started = await this.defaultProvider.start(user, enteredUsername, true, selected, signal);
        await this.users.saveUserSnapshot(user);
        return started;
      }
      const available = user ? this.providers.filter(provider => provider.enabled
        && (!user.PasswordResetProviderId || equalsIgnoreCase(provider.id, user.PasswordResetProviderId))) : [];
      const provider = available[0] ?? this.defaultProvider;
      const result = await provider.start(user, enteredUsername, isInNetwork);
      if (user && isInNetwork) await this.users.saveUserSnapshot(user);
      return result;
    });
  }

  redeem(pin: string, signal?: AbortSignal) {
    return this.#run(async () => {
      let unmatchedDefault: unknown;
      for (const provider of this.providers) {
        try {
          const result = provider === this.defaultProvider ? await this.defaultProvider.redeem(pin, signal) : await provider.redeem(pin);
          if (result.Success) return result;
        } catch (error) {
          if (provider !== this.defaultProvider || failureProperty(error, 'code') !== 'reset-pin-not-found') throw error;
          unmatchedDefault = error;
        }
      }
      if (unmatchedDefault) throw unmatchedDefault;
      return { Success: false, UsersReset: [] };
    });
  }

  close() {
    this.#closed = true;
    return this.#closing ??= Promise.allSettled([...this.#pending]).then(() => {});
  }
}
