import { createHash, randomUUID } from 'node:crypto';
import { finished } from 'node:stream/promises';
import { BinaryResult } from './binary-result.js';
import { HttpResult } from './binding.js';
import type { RouteRegistrar, ApplicationAuthentication } from './route-contracts.js';
import type { LifecycleControl } from '../system/lifecycle.js';
import type { ProductionEnvironment } from '../production-target.js';
import { AUTHENTICATION_PROVIDER } from '../users/native.js';
import { transferablePassword } from '../core/password.js';

export interface MigrationActivation {
  environment: ProductionEnvironment;
  commit(): Promise<void>;
  cancel(): Promise<void>;
}

export type LocalMigrationOwner = { name: string; verifier: string };
export interface MigrationControl {
  request(owner: string, input: Record<string, unknown>, localOwner?: LocalMigrationOwner, openSetup?: boolean, session?: string): Promise<{
    body: object; restart?: { commit(): void; cancel(): void };
  }>;
  beforeStart(): Promise<MigrationActivation | void>;
}

export function registerMigrationRoutes(add: RouteRegistrar, services: {
  migration?: MigrationControl; systemLifecycle?: Pick<LifecycleControl, 'admit'>;
  startup?: { reserveImport?(): Promise<(() => void) | undefined> };
  configuration: { IsStartupWizardCompleted?: boolean };
  authentication: Pick<ApplicationAuthentication, 'isLocalNetwork'>; serverId?: string;
}) {
  const { migration, systemLifecycle, startup } = services;
  if (!migration || !systemLifecycle) return;
  const options = { body: true, bodyDocument: true, bindBody: (_body: unknown, source: string) =>
    source.length > 65536 ? null : JSON.parse(source) as unknown };
  const respond = (result: Awaited<ReturnType<MigrationControl['request']>>, release?: () => void) => {
    const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
    const restart = result.restart;
    if (!restart) { release?.(); return new HttpResult(200, result.body, { headers }); }
    let reservation: ReturnType<LifecycleControl['admit']>;
    try { reservation = systemLifecycle.admit('restart'); }
    catch { release?.(); restart.cancel(); return new HttpResult(503); }
    return new BinaryResult(async (_request, response) => {
      try {
        const sent = finished(response, { cleanup: true });
        response.writeHead(202, { ...headers, 'Content-Type': 'application/json' });
        response.end(JSON.stringify(result.body));
        await sent;
        restart.commit();
        reservation.commit();
        release = undefined;
      } finally {
        restart.cancel();
        reservation.cancel();
        release?.();
      }
    });
  };

  // Same unclaimed installation as the first-run wizard. The temporary
  // handle binds one Client flow to one server and import direction. It
  // cannot be used to sign in or to call any administration route.
  const unconfigured = () => services.configuration.IsStartupWizardCompleted === false;
  const reserve = startup?.reserveImport?.bind(startup);
  if (reserve) add('POST', '/Startup/Import', async ({ request, remoteEndPoint, query, body }) => {
    if (!unconfigured() || !services.serverId ||
      !services.authentication.isLocalNetwork(remoteEndPoint) || query.size ||
      request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json' ||
      !(request.headers.authorization || request.headers['x-emby-authorization'])) return new HttpResult(403);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return new HttpResult(400);
    const { ticket, startupServerId, ...input } = body as Record<string, unknown>;
    if (startupServerId !== services.serverId || (input.direction !== 'from-emby' && input.direction !== 'from-jellyfin'
      && input.direction !== 'from-backup'))
      return new HttpResult(403);
    const first = ticket === undefined && input.action === 'status';
    const key = first ? randomUUID() : ticket;
    if (typeof key !== 'string' || !/^[0-9a-f-]{36}$/.test(key)) return new HttpResult(403);
    const release = await reserve();
    if (!release) return new HttpResult(403);
    try {
      if (!unconfigured()) { release(); return new HttpResult(403); }
      const owner = 'setup:' + createHash('sha256').update([services.serverId, input.direction, key].join('/')).digest('hex');
      const result = await migration.request(owner, input, undefined, first);
      if (first) result.body = { ...result.body, ticket: key };
      return respond(result, release);
    } catch (error) { release(); throw error; }
  }, { ...options, policy: 'FirstTimeSetupOrElevated' });

  add('POST', '/System/Migrations', async ({ request, auth, body, query }) => {
    if (!auth.IsAuthenticated || !auth.IsAdministrator || !auth.Token || query.size ||
      !(request.headers.authorization || request.headers['x-emby-authorization'])) return new HttpResult(403);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return new HttpResult(400);
    const owner = createHash('sha256').update(auth.IsApiKey ? 'key:' + auth.Token : 'user:' + auth.UserId).digest('hex');
    const localOwner = !auth.IsApiKey && auth.User?.AuthenticationProviderId === AUTHENTICATION_PROVIDER &&
      auth.User.Policy.IsAdministrator && !auth.User.Policy.IsDisabled && !auth.User.MustUpdatePassword &&
      typeof auth.User.Password === 'string' && transferablePassword(auth.User.Password)
      ? { name: auth.User.Username, verifier: auth.User.Password } : undefined;
    const session = createHash('sha256').update(auth.Token).digest('hex');
    return respond(await migration.request(owner, body as Record<string, unknown>, localOwner, false, session));
  }, { ...options, policy: 'RequiresElevation' });
}
