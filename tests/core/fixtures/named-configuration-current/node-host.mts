import { fixtureField } from '../../../helpers/required-fixture.ts';

import { testDouble } from '../../../helpers/test-double.ts';
import { NamedConfigurationStore } from '../../../../src/core/named-configuration-store.js';
import { defaultConfiguration } from '../../../../src/core/configuration-xml.js';
import { AuthenticationService } from '../../../../src/users/authentication-service.js';
import { createTestApplication, fixtureAuthentication } from '../../../helpers/application.ts';

// The fixture supplies credential resolution and optional encoder discovery. Routing, authorization,
// typed body binding, output formatting and persistence use the application.
export async function namedComponentHost({ configurationDirectoryPath, onError, onFailure, fileSystem, mediaEncoder }: {
  configurationDirectoryPath: string;
  onError: (error: unknown) => void;
  onFailure?: (arg: { method: unknown; url: unknown; phase: unknown; error: unknown; }) => unknown;
  fileSystem?: unknown;
  mediaEncoder?: import('../../../../src/http/application.js').ApplicationServices['mediaEncoder'];
}) {
  const store = new NamedConfigurationStore({ configurationDirectoryPath, onError, ...((fileSystem && { fileSystem }) as object) });
  const authentication = new AuthenticationService({ store: testDouble<import('../../../../src/database/query-contracts.js').PostgresStore<import('../../../../src/users/device-contracts.js').DeviceDatabase>>({}), users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof AuthenticationService>[0]>["users"]>>({}), serverId: 'named-component', isLocalNetwork: () => true });
  authentication.authenticate = async request => {
    const identity = fixtureField(request.headers, 'x-identity') ?? 'admin';
    const authenticated = identity !== 'anonymous' && identity !== 'invalid';
    return fixtureAuthentication(authentication, request, { IsAuthenticated: authenticated, IsAdministrator: authenticated && identity !== 'regular', IsApiKey: identity === 'apiKey',
      UserId: 'f82b0000000000000000000000000001', User: testDouble<NonNullable<import('../../../../src/users/authentication-service.js').AuthenticatedUser>>({ Id: 'f82b0000000000000000000000000001',
        Policy: { EnableRemoteAccess: true, IsAdministrator: false }, AccessSchedules: [] }) });
  };
  const application = await createTestApplication({
    configuration: { ...defaultConfiguration('server'), IsStartupWizardCompleted: true }, authentication, namedConfiguration: store, mediaEncoder,
    onError(error, context) {
      if (context) onFailure?.({ method: context.request.method, url: context.request.url, phase: context.phase, error });
      onError(error);
    },
  });
  return { store, server: application.server, async close() {
    application.beginClose();
    await application.drainRequests();
    try { if (application.server.listening) await new Promise<void>((resolve, reject) => application.server.close(error => error ? reject(error) : resolve())); }
    finally { await store.close(); }
  } };
}
