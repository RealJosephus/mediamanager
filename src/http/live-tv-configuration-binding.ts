import resource from '../core/resources/live-tv-configuration-model.json' with { type: 'json' };
import type { ConfigurationModel, ConfigurationType } from '../core/configuration-contract.js';
import { BindingError } from './binding.js';
import { bindJsonModel, validateJsonModel, type JsonModelObjectRule, type JsonModelRule, type JsonModelSchema } from './json-model-binding.js';

const model: ConfigurationModel = resource;
const objectRule = (reference: string): JsonModelObjectRule => ({ type: 'object', reference, nullable: true,
  clrType: (reference === 'NameValuePair' ? 'MediaBrowser.Model.Dto.' : 'MediaBrowser.Model.LiveTv.') + reference });

function rule(type: ConfigurationType): JsonModelRule {
  const nullable = ['string', 'object', 'array'].includes(type.kind) || type.nullable === true;
  if (type.kind === 'object' && type.reference !== undefined) return objectRule(type.reference);
  if (type.kind === 'array' && type.item !== undefined) {
    const item = rule(type.item);
    return { type: 'array', clrType: item.clrType + '[]', nullable, item };
  }
  const clrTypes = { string: 'System.String', integer: 'System.Int32', boolean: 'System.Boolean' };
  if (type.kind === 'string' || type.kind === 'integer' || type.kind === 'boolean') {
    return { type: type.kind, clrType: clrTypes[type.kind], nullable };
  }
  throw new TypeError('Unsupported Live TV configuration property.');
}
export const liveTvConfigurationDefinitions: JsonModelSchema['definitions'] = Object.fromEntries(Object.entries(model.definitions).map(([name, definition]) =>
  [name, { defaults: definition.defaults, fields: Object.fromEntries(Object.entries(definition.fields).map(([name, field]) => [name, rule(field.type)])) }]));
const schema = { definitions: { ...liveTvConfigurationDefinitions, LiveTvOptions: {
  ...liveTvConfigurationDefinitions.LiveTvOptions,
  required: ['TunerHosts', 'ListingProviders', 'MediaLocationsCreated', 'RecordingPostProcessorArguments']
} } } satisfies JsonModelSchema;
const root = objectRule(model.roots.livetv.type.reference);
root.clrType += 'Dto';

export function bindLiveTvConfiguration(body: unknown, source?: string | null) {
  const configuration = bindJsonModel(body, { schema, root, source });
  if (configuration == null) throw new BindingError('', 'A non-empty request body is required.');
  validateJsonModel(configuration, { schema, root });
  return configuration;
}
