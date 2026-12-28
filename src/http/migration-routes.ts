import { createHash } from 'node:crypto';
import { finished } from 'node:stream/promises';
import { BinaryResult } from './binary-result.js';
import { HttpResult } from './binding.js';
import type { RouteRegistrar } from './route-contracts.js';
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
  request(owner: string, input: Record<string, unknown>, localOwner?: LocalMigrationOwner): Promise<{
    body: object; restart?: { commit(): void; cancel(): void };
  }>;
  beforeStart(): Promise<MigrationActivation | void>;
}

/** Admission to a cold conversion is a management operation. Grant it
 * only to a currently authorized account, never an anonymous setup client. */
export function registerMigrationRoutes(add: RouteRegistrar, { migration, systemLifecycle }: {
  migration?: MigrationControl; systemLifecycle?: Pick<LifecycleControl, 'admit'>;
}) {
  if (!migration || !systemLifecycle) return;
  add('POST', '/System/Migrations', async ({ request, auth, body, query }) => {
    if (!auth.IsAuthenticated || !auth.IsAdministrator || !auth.Token || query.size ||
      !(request.headers.authorization || request.headers['x-emby-authorization'])) return new HttpResult(403);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return new HttpResult(400);
    const owner = createHash('sha256').update(auth.IsApiKey ? 'key:' + auth.Token : 'user:' + auth.UserId).digest('hex');
    const localOwner = !auth.IsApiKey && auth.User?.AuthenticationProviderId === AUTHENTICATION_PROVIDER &&
      auth.User.Policy.IsAdministrator && !auth.User.Policy.IsDisabled && !auth.User.MustUpdatePassword &&
      typeof auth.User.Password === 'string' && transferablePassword(auth.User.Password)
      ? { name: auth.User.Username, verifier: auth.User.Password } : undefined;
    const result = await migration.request(owner, body as Record<string, unknown>, localOwner);
    const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
    const restart = result.restart;
    if (!restart) return new HttpResult(200, result.body, { headers });
    let reservation: ReturnType<LifecycleControl['admit']>;
    try { reservation = systemLifecycle.admit('restart'); }
    catch { restart.cancel(); return new HttpResult(503); }
    return new BinaryResult(async (_request, response) => {
      try {
        const sent = finished(response, { cleanup: true });
        response.writeHead(202, { ...headers, 'Content-Type': 'application/json' });
        response.end(JSON.stringify(result.body));
        await sent;
        restart.commit();
        reservation.commit();
      } finally {
        restart.cancel();
        reservation.cancel();
      }
    });
  }, { policy: 'RequiresElevation', body: true, bodyDocument: true, bindBody: (_body, source) =>
    source.length > 65536 ? null : JSON.parse(source) as unknown });
}
