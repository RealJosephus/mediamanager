import resource from '../core/resources/configuration-model.json' with { type: 'json' };
import type { ConfigurationModel, ConfigurationType, ConfigurationValues } from '../core/configuration-contract.js';
import { namedConfigurationRoots, type NamedConfigurationRoot } from '../core/named-configuration-store.js';
import { BindingError } from './binding.js';
import { bindJsonModel, validateJsonModel, type JsonModelObjectRule, type JsonModelRule, type JsonModelSchema } from './json-model-binding.js';
import { networkConfigurationBaseUrl } from '../core/network-configuration.js';

const model: ConfigurationModel = resource;
const configurationType = (name: string) => (name === 'NetworkConfiguration' ? 'MediaBrowser.Common.Net.' : 'MediaBrowser.Model.Configuration.') + name + 'Dto';
const objectRule = (reference: string): JsonModelObjectRule => ({ type: 'object', reference, clrType: configurationType(reference), nullable: true });
function rule(type: ConfigurationType): JsonModelRule {
  const nullable = ['string', 'object', 'array'].includes(type.kind) || type.nullable === true;
  if (type.kind === 'object' && type.reference !== undefined) return objectRule(type.reference);
  if (type.kind === 'array' && type.item !== undefined) {
    const item = rule(type.item);
    return { type: 'array', clrType: item.clrType + '[]', nullable, item };
  }
  if (type.kind === 'enum' && type.name !== undefined && type.members !== undefined) return { type: 'enum', nullable,
    clrType: 'MediaBrowser.Model.' + (type.name === 'HlsAudioSeekStrategy' ? 'Configuration.' : 'Entities.') + type.name,
    values: Object.fromEntries(type.members.map(({ name, value }) => {
      if (typeof value !== 'number') throw new TypeError('Expected a numeric named configuration enum member.');
      return [name, value];
    })) };
  const kind = type.kind === 'number' ? type.single ? 'float' : 'double' : type.kind;
  const clrTypes = { string: 'System.String', boolean: 'System.Boolean', integer: 'System.Int32', double: 'System.Double', float: 'System.Single' };
  if (kind === 'string' || kind === 'boolean' || kind === 'integer' || kind === 'double' || kind === 'float') {
    return { type: kind, clrType: clrTypes[kind], nullable };
  }
  throw new TypeError('Unsupported named configuration field.');
}
const required: Readonly<Partial<Record<string, readonly string[]>>> = {
  NetworkConfiguration: ['BaseUrl', 'LocalNetworkSubnets', 'LocalNetworkAddresses', 'KnownProxies', 'VirtualInterfaceNames',
    'PublishedServerUriBySubnet', 'RemoteIPFilter'],
  XbmcMetadataOptions: ['ReleaseDateFormat'],
};
const schema = { definitions: Object.fromEntries(namedConfigurationRoots.map(key => model.roots[key].type.reference).map(name => [name, {
  defaults: model.definitions[name].defaults,
  fields: Object.fromEntries(Object.entries(model.definitions[name].fields).map(([name, field]) => [name, rule(field.type)])),
  required: required[name],
}])) } satisfies JsonModelSchema;

export function namedConfigurationDto(key: NamedConfigurationRoot, value: Readonly<ConfigurationValues>) {
  const fields = schema.definitions[model.roots[key].type.reference].fields;
  return Object.fromEntries(Object.keys(fields).map(name => [name, value[name]]));
}

export function namedConfigurationBody(key: NamedConfigurationRoot) {
  const root = objectRule(model.roots[key].type.reference);
  return { body: true as const, bodyType: root.clrType, bodyParameter: 'configuration', bindBody(body: unknown, source?: string | null) {
    const dto = bindJsonModel(body, { root, schema, source });
    if (dto == null) throw new BindingError('', 'A non-empty request body is required.');
    validateJsonModel(dto, { schema, root });
    return key === 'network' ? networkConfigurationBaseUrl(dto) : dto;
  } };
}
