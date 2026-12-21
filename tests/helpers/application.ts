import { testDouble, type TestDoubleInput } from './test-double.ts';
import type { readAuthorization } from '../../src/core/authorization.js';
import type { AuthenticatedUser, RequestAuthentication } from '../../src/users/authentication-service.js';
import { createServer } from 'node:http';
import { createApplication, type ApplicationServices } from '../../src/http/application.js';

// Component fixtures explicitly own a plain HTTP transport. Formal runtime
// tests use NetworkHost, including its real bind/TLS/startup/rollback lifecycle.
export async function createTestApplication(services?: TestDoubleInput<ApplicationServices, true>) {
  const application = await createApplication(services as ApplicationServices | undefined);
  const server = createServer(application.handler);
  application.webSockets?.attach(server);
  return { ...application, server };
}

/** Keep request parsing and authorization on the real service while controlling the test identity. */
export function fixtureAuthentication<User extends AuthenticatedUser = AuthenticatedUser>(authentication: { read: typeof readAuthorization },
  request: Parameters<typeof readAuthorization>[0],
  identity: Pick<RequestAuthentication, 'IsAuthenticated'> & Partial<Pick<RequestAuthentication, 'IsAdministrator' | 'IsApiKey' | 'UserId'>>
    & { User?: TestDoubleInput<NoInfer<User>> | null }): RequestAuthentication<User> {
  const User = identity.User === undefined ? undefined : identity.User === null ? null : testDouble<User>(identity.User);
  return { ...authentication.read(request), UserId: '0'.repeat(32), IsApiKey: false, IsAdministrator: false, ...identity, User };
}
