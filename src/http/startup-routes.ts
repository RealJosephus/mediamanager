import { BindingError, HttpResult, noContent, notFound } from './binding.js';
import { configurationCheck, resourceSnapshot } from './configuration-revision.js';
import { bindJsonModel, type JsonModelObject, type JsonModelObjectRule, type JsonModelRule, type JsonModelSchema } from './json-model-binding.js';
import type { RouteBindingContext, RouteRegistrar } from './route-contracts.js';
import type { StartupService } from '../users/startup-service.js';

type StartupRouteService = Pick<StartupService<{ Id: string; Username: string }>,
  'getConfiguration' | 'updateConfiguration' | 'updateRemoteAccess' | 'complete' | 'getUser' | 'updateUser'>
  & Partial<Pick<StartupService<{ Id: string; Username: string }>, 'reserveImport' | 'setupProgress'>>;

type NetworkSettings = Parameters<StartupRouteService['updateRemoteAccess']>[0];
const string = { type: 'string', clrType: 'System.String', nullable: true } satisfies JsonModelRule;
const definitions = {
  StartupConfigurationDto: { defaults: { ServerName: null, UICulture: null, MetadataCountryCode: null, PreferredMetadataLanguage: null },
    fields: { ServerName: string, UICulture: string, MetadataCountryCode: string, PreferredMetadataLanguage: string } },
  StartupRemoteAccessDto: { defaults: { EnableRemoteAccess: false },
    fields: { EnableRemoteAccess: { type: 'boolean', clrType: 'System.Boolean', nullable: false } } },
  StartupUserDto: { defaults: { Name: null, Password: null }, fields: { Name: string, Password: string } }
} satisfies JsonModelSchema['definitions'];
function bodyOptions<Result>(name: keyof typeof definitions, parameter: string, project: (value: JsonModelObject, form: boolean) => Result,
  formProject?: (values: Record<string, string>) => Result) {
  const root = { type: 'object', reference: name, clrType: 'Jellyfin.Api.Models.StartupDtos.' + name } satisfies JsonModelObjectRule;
  return { body: true as const, allowForm: 'emby' as const, bodyType: root.clrType, bodyParameter: parameter,
    bindBody(body: unknown, source: string, context: RouteBindingContext) {
      if (body == null) throw new BindingError('', 'A non-empty request body is required.');
      if (context?.form && formProject) {
        const fields: Record<string, string> = Object.create(null);
        for (const [key, value] of Object.entries(body)) {
          if (typeof value !== 'string') throw new BindingError(key, 'Expected a form field.');
          fields[key.toLowerCase()] = value;
        }
        return formProject(fields);
      }
      const value = bindJsonModel(body, { schema: { definitions }, root, source });
      if (value == null) throw new TypeError('Expected a bound startup DTO.');
      return project(value, !!context?.form);
    },
  };
}

function nullableText(value: unknown): string | null {
  if (value === null || typeof value === 'string') return value;
  throw new TypeError('Expected a bound startup text field.');
}

const configurationBody = bodyOptions<Parameters<StartupRouteService['updateConfiguration']>[0]>(
  'StartupConfigurationDto', 'startupConfiguration', value => ({
  ServerName: nullableText(value.ServerName), UICulture: nullableText(value.UICulture),
  MetadataCountryCode: nullableText(value.MetadataCountryCode), PreferredMetadataLanguage: nullableText(value.PreferredMetadataLanguage)
}), fields => {
  const keys = Object.keys(definitions.StartupConfigurationDto.fields).filter(key => Object.hasOwn(fields, key.toLowerCase()));
  if (!keys.length) throw new BindingError('', 'Expected startup settings.');
  return Object.fromEntries(keys.map(key => [key, fields[key.toLowerCase()]]));
});
const remoteAccessBody = bodyOptions<NetworkSettings>(
  'StartupRemoteAccessDto', 'startupRemoteAccessDto', ({ EnableRemoteAccess }) => {
  if (typeof EnableRemoteAccess !== 'boolean') throw new TypeError('Expected a bound startup Boolean field.');
  return { EnableRemoteAccess };
}, fields => {
  // The Emby wizard asks about port mapping only. Absence of the remote access
  // control must leave the existing network access policy untouched.
  const values: NetworkSettings = {};
  for (const [name, target] of [['enableautomaticportmapping', 'EnableUPnP'], ['enableremoteaccess', 'EnableRemoteAccess']] as const) {
    const raw = fields[name];
    if (raw === undefined) continue;
    if (!/^(true|false)$/iu.test(raw)) throw new BindingError(name, 'Expected a Boolean.');
    values[target] = raw.toLowerCase() === 'true';
  }
  if (!Object.keys(values).length) throw new BindingError('', 'Expected network settings.');
  return values;
});
const userBody = bodyOptions('StartupUserDto', 'startupUserDto', (value, form) => ({
  Name: nullableText(value.Name), Password: nullableText(value.Password), form
}));

export function registerStartupRoutes(add: RouteRegistrar, { startup }: { startup?: StartupRouteService }) {
  if (!startup) return;
  const policy = 'FirstTimeSetupOrElevated';
  const settings = '/Startup/Configuration';
  add('GET', settings, async ({ request }) => resourceSnapshot(request, settings, await startup.getConfiguration()),
    { policy, corsExposeHeaders: ['ETag'] });
  add('POST', settings, async ({ body, request }) => {
    await startup.updateConfiguration(body, configurationCheck(request, settings, current => current));
    return noContent();
  }, { policy, ...configurationBody });
  add('POST', '/Startup/RemoteAccess', async ({ body }) => { await startup.updateRemoteAccess(body); return noContent(); },
    { policy, ...remoteAccessBody });
  add('POST', '/Startup/Complete', async () => { await startup.complete(); return noContent(); }, { policy });
  add('GET', ['/Startup/User', '/Startup/FirstUser'], ({ query }) =>
    query.get('preview') === 'true' ? startup.getUser(true) : startup.getUser(), { policy });
  add('POST', '/Startup/User', async ({ body }) => {
    const result = await startup.updateUser(body);
    if (result === 'missing') return notFound();
    if (result === 'configured') return new HttpResult(403);
    if (result === 'empty-password') return new HttpResult(400, 'Password must not be empty');
    return body.form ? startup.getUser() : noContent();
  }, { policy, ...userBody });
}
