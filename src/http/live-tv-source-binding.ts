import { BindingError, member } from './binding.js';
import { bindJsonModel, validateJsonModel, type JsonModelObjectRule, type JsonModelRule, type JsonModelSchema } from './json-model-binding.js';
import { liveTvConfigurationDefinitions } from './live-tv-configuration-binding.js';

const mappingFields = ['ProviderId', 'TunerChannelId', 'ProviderChannelId'];
const schema = { definitions: { ...liveTvConfigurationDefinitions, SetChannelMappingDto: {
  defaults: Object.fromEntries(mappingFields.map(name => [name, ''])),
  fields: Object.fromEntries(mappingFields.map(name => [name, { type: 'string', clrType: 'System.String', nullable: true } satisfies JsonModelRule])),
  required: mappingFields, nonEmpty: mappingFields
} } } satisfies JsonModelSchema;

function bind(name: string, clrType: string) {
  const root = { type: 'object', reference: name, nullable: true, clrType } satisfies JsonModelObjectRule;
  return (body: unknown, source?: string | null) => {
    const value = bindJsonModel(body, { schema, root, source });
    if (value == null) throw new BindingError('', 'A non-empty request body is required.');
    return validateJsonModel(value, { schema, root });
  };
}

export const bindTunerHostInfo = bind('TunerHostInfo', 'MediaBrowser.Model.LiveTv.TunerHostInfo');
export const bindListingsProviderInfo = bind('ListingsProviderInfo', 'MediaBrowser.Model.LiveTv.ListingsProviderInfo');
const bindMapping = bind('SetChannelMappingDto', 'Jellyfin.Api.Models.LiveTvDtos.SetChannelMappingDto');
type SetChannelMapping = { ProviderId: string; TunerChannelId: string; ProviderChannelId: string };

function isSetChannelMapping(value: Record<string, unknown>): value is SetChannelMapping {
  return typeof value.ProviderId === 'string' && typeof value.TunerChannelId === 'string' && typeof value.ProviderChannelId === 'string';
}

export function bindSetChannelMapping(body: unknown, source?: string | null) {
  const value = bindMapping(body, source);
  if (!isSetChannelMapping(value)) throw new TypeError('Expected validated channel mapping fields.');
  return value;
}

export function bindManagedChannelMapping(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BindingError('dto', 'A channel mapping is required.');
  function field(value: unknown, name: string) {
    if (value == null || value === '') return null;
    if (typeof value !== 'string' || value.includes('\0') || !value.trim()) throw new BindingError(name, 'Invalid channel mapping.');
    return value;
  }
  const TunerChannelId = field(member(body, 'TunerChannelId'), 'TunerChannelId');
  if (!TunerChannelId) throw new BindingError('TunerChannelId', 'A management ID is required.');
  const ProviderId = field(member(body, 'ProviderId'), 'ProviderId');
  // The disabled selector still contains the last channel after choosing None.
  const ProviderChannelId = ProviderId === 'none' ? null : field(member(body, 'ProviderChannelId'), 'ProviderChannelId');
  return { ProviderId, TunerChannelId, ProviderChannelId };
}
