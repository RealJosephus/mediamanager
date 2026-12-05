import { BindingError, HttpResult, noContent, notFound } from './binding.js';
import { bindJsonModel, type JsonModelObject, type JsonModelObjectRule, type JsonModelRule, type JsonModelSchema } from './json-model-binding.js';
import type { RouteRegistrar } from './route-contracts.js';
import type { StartupService } from '../users/startup-service.js';

const string = { type: 'string', clrType: 'System.String', nullable: true } satisfies JsonModelRule;
const definitions = {
  StartupConfigurationDto: { defaults: { ServerName: null, UICulture: null, MetadataCountryCode: null, PreferredMetadataLanguage: null },
    fields: { ServerName: string, UICulture: string, MetadataCountryCode: string, PreferredMetadataLanguage: string } },
  StartupRemoteAccessDto: { defaults: { EnableRemoteAccess: false },
    fields: { EnableRemoteAccess: { type: 'boolean', clrType: 'System.Boolean', nullable: false } } },
  StartupUserDto: { defaults: { Name: null, Password: null }, fields: { Name: string, Password: string } }
} satisfies JsonModelSchema['definitions'];
function bodyOptions<Result>(name: keyof typeof definitions, parameter: string, project: (value: JsonModelObject) => Result) {
  const root = { type: 'object', reference: name, clrType: 'Jellyfin.Api.Models.StartupDtos.' + name } satisfies JsonModelObjectRule;
  return { body: true as const, bodyType: root.clrType, bodyParameter: parameter, bindBody: (body: unknown, source: string) => {
    if (body == null) throw new BindingError('', 'A non-empty request body is required.');
    const value = bindJsonModel(body, { schema: { definitions }, root, source });
    if (value == null) throw new TypeError('Expected a bound startup DTO.');
    return project(value);
  } };
}

function nullableText(value: unknown): string | null {
  if (value === null || typeof value === 'string') return value;
  throw new TypeError('Expected a bound startup text field.');
}

const configurationBody = bodyOptions('StartupConfigurationDto', 'startupConfiguration', value => ({
  ServerName: nullableText(value.ServerName), UICulture: nullableText(value.UICulture),
  MetadataCountryCode: nullableText(value.MetadataCountryCode), PreferredMetadataLanguage: nullableText(value.PreferredMetadataLanguage)
}));
const remoteAccessBody = bodyOptions('StartupRemoteAccessDto', 'startupRemoteAccessDto', ({ EnableRemoteAccess }) => {
  if (typeof EnableRemoteAccess !== 'boolean') throw new TypeError('Expected a bound startup Boolean field.');
  return { EnableRemoteAccess };
});
const userBody = bodyOptions('StartupUserDto', 'startupUserDto', value => ({
  Name: nullableText(value.Name), Password: nullableText(value.Password)
}));

type StartupRouteService = Pick<StartupService<{ Id: string; Username: string }>,
  'getConfiguration' | 'updateConfiguration' | 'updateRemoteAccess' | 'complete' | 'getUser' | 'updateUser'>;

export function registerStartupRoutes(add: RouteRegistrar, { startup }: { startup?: StartupRouteService }) {
  if (!startup) return;
  const policy = 'FirstTimeSetupOrElevated';
  add('GET', '/Startup/Configuration', () => startup.getConfiguration(), { policy });
  add('POST', '/Startup/Configuration', async ({ body }) => { await startup.updateConfiguration(body); return noContent(); },
    { policy, ...configurationBody });
  add('POST', '/Startup/RemoteAccess', async ({ body }) => { await startup.updateRemoteAccess(body); return noContent(); },
    { policy, ...remoteAccessBody });
  add('POST', '/Startup/Complete', async () => { await startup.complete(); return noContent(); }, { policy });
  add('GET', ['/Startup/User', '/Startup/FirstUser'], () => startup.getUser(), { policy });
  add('POST', '/Startup/User', async ({ body }) => {
    const result = await startup.updateUser(body);
    if (result === 'missing') return notFound();
    if (result === 'configured') return new HttpResult(403);
    if (result === 'empty-password') return new HttpResult(400, 'Password must not be empty');
    return noContent();
  }, { policy, ...userBody });
}
