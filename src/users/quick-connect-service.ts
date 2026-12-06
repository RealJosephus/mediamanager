import { randomBytes, randomInt } from 'node:crypto';
import { domainError, wireDate } from './native.js';

const timeout = 10 * 60_000;
const defaultMaxRequests = 4096;
interface QuickConnectRequest {
  Authenticated: boolean;
  Secret: string;
  Code: string;
  DeviceId: string;
  DeviceName: string;
  AppName: string;
  AppVersion: string;
  DateAdded: string | null;
}

interface QuickConnectAuthorization {
  DeviceId: string;
  Device: string;
  Client: string;
  Version: string;
}

interface QuickConnectOptions<Auth> {
  configuration: { QuickConnectAvailable?: boolean | null };
  authentication: { authenticateDirect(userId: string, authorization: QuickConnectAuthorization): Auth | PromiseLike<Auth> };
  now?: () => Date;
  maxRequests?: number;
}

const expiredRequest = (request: QuickConnectRequest, minimum: number) => Date.parse(request.DateAdded ?? '') < minimum;

export class QuickConnectService<Auth> {
  declare readonly options: QuickConnectOptions<Auth>;
  declare readonly authentication: QuickConnectOptions<Auth>['authentication'];
  declare readonly now: () => Date;
  #requests = new Map<string, QuickConnectRequest>();
  #bySecret = new Map<string, QuickConnectRequest>();
  #authorizing = new Set<string>();
  #authorized = new Map<string, { timestamp: number; result: Auth }>();
  #pending = new Set<Promise<boolean>>();
  #closed = false;
  #closing?: Promise<void>;
  #maxRequests: number;

  constructor(options: QuickConnectOptions<Auth>) {
    const { configuration, authentication, now = () => new Date(), maxRequests = defaultMaxRequests } = options;
    if (!configuration || typeof authentication?.authenticateDirect !== 'function') {
      throw new TypeError('Quick connect requires configuration and direct authentication.');
    }
    this.#maxRequests = maxRequests;
    Object.assign(this, { options, authentication, now });
  }

  get configuration() { return this.options.configuration; }

  get enabled() { return this.configuration.QuickConnectAvailable ?? true; }

  #assertActive() {
    if (this.#closed) throw domainError(503, 'Quick connect is closed.');
    if (!this.enabled) throw domainError(401, 'Quick connect is not active on this server');
  }

  #expire() {
    const minimum = this.now().getTime() - timeout;
    for (const [secret, result] of this.#authorized) if (result.timestamp < minimum) this.#authorized.delete(secret);
    for (const [code, request] of this.#requests) {
      // The public request and authentication result have independent deadlines.
      // Either an in-flight authorization or a retained result still owns the slot.
      if (expiredRequest(request, minimum) && !this.#authorizing.has(code) && !this.#authorized.has(request.Secret)) {
        this.#requests.delete(code);
        this.#bySecret.delete(request.Secret);
      }
    }
    return minimum;
  }

  initiate(authorization: Readonly<Partial<Record<keyof QuickConnectAuthorization, unknown>>>) {
    const required = (field: keyof QuickConnectAuthorization): string => {
      const value = authorization[field];
      if (typeof value !== 'string' || !value) throw domainError(400, `${field} is required.`);
      return value;
    };
    const DeviceId = required('DeviceId'), DeviceName = required('Device'), AppName = required('Client'), AppVersion = required('Version');
    this.#assertActive();
    this.#expire();
    if (this.#requests.size >= this.#maxRequests) {
      throw domainError(503, 'Too many active quick connect requests.');
    }
    let code;
    do { code = String(randomInt(100000, 1000000)); } while (this.#requests.has(code));
    const result = { Authenticated: false, Secret: randomBytes(32).toString('hex').toUpperCase(),
      Code: code, DeviceId, DeviceName, AppName, AppVersion, DateAdded: wireDate(this.now().toISOString()) };
    this.#requests.set(result.Code, result);
    this.#bySecret.set(result.Secret, result);
    return { ...result };
  }

  connect(secret: string) {
    this.#assertActive();
    const minimum = this.#expire();
    const request = this.#bySecret.get(secret);
    if (request && !expiredRequest(request, minimum)) return { ...request };
    throw domainError(404, 'Unable to find request with provided secret');
  }

  authorize(userId: string, code: string) {
    try {
      this.#assertActive();
      const minimum = this.#expire();
      const request = this.#requests.get(code);
      if (!request || expiredRequest(request, minimum)) throw domainError(404, 'Unable to find request');
      if (request.Authenticated || this.#authorizing.has(code)) throw domainError(500, 'Request is already authorized');
      // Native authorization advances the pending request before authentication,
      // including a failed attempt. Its result has a separate ten-minute expiry.
      request.DateAdded = wireDate(new Date(this.now().getTime() + 60_000).toISOString());
      this.#authorizing.add(code);
      const operation = Promise.resolve().then(() => this.authentication.authenticateDirect(userId, {
        DeviceId: request.DeviceId, Device: request.DeviceName, Client: request.AppName, Version: request.AppVersion
      })).then(result => {
        this.#authorized.set(request.Secret, { timestamp: this.now().getTime(), result });
        request.Authenticated = true;
        return true;
      }).finally(() => {
        this.#authorizing.delete(code);
      });
      this.#pending.add(operation);
      void operation.then(() => this.#pending.delete(operation), () => this.#pending.delete(operation));
      return operation;
    } catch (error) { return Promise.reject(error); }
  }

  authenticate(secret: string) {
    this.#assertActive();
    this.#expire();
    const authorized = this.#authorized.get(secret);
    if (!authorized) throw domainError(404, 'Unable to find request');
    return authorized.result;
  }

  close() {
    this.#closed = true;
    return this.#closing ??= (async () => {
      await Promise.allSettled([...this.#pending]);
      this.#requests.clear();
      this.#bySecret.clear();
      this.#authorizing.clear();
      this.#authorized.clear();
    })();
  }
}
