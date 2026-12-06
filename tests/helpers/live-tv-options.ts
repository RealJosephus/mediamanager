import model from '../../src/core/resources/live-tv-configuration-model.json' with { type: 'json' };

import type { ConfigurationModel, ConfigurationType } from '../../src/core/configuration-contract.js';
import type { LiveTvConfiguration, LiveTvListingsConfiguration } from '../../src/core/live-tv-configuration-store.js';
import type { TunerHostInfo } from '../../src/plugins/tuner-provider-types.js';
import assert from 'node:assert/strict';

const schema: ConfigurationModel = model;

// Source managers receive stored options, including explicitly null lists.
function withDefaults(type: ConfigurationType, value: unknown): unknown {
  if (value == null) return value;
  if (type.kind === 'array') {
    assert.ok(type.item && Array.isArray(value));
    const item = type.item;
    return value.map(entry => withDefaults(item, entry));
  }
  if (type.kind !== 'object') return value;

  assert.ok(type.reference && typeof value === 'object');
  const { defaults, fields } = schema.definitions[type.reference];
  const result = { ...structuredClone(defaults) };
  for (const [name, child] of Object.entries(value)) result[name] = withDefaults(fields[name].type, child);
  return result;
}

type ConfigurationInput = Omit<Partial<LiveTvConfiguration>, 'TunerHosts' | 'ListingProviders'> & {
  TunerHosts?: readonly (Partial<TunerHostInfo> | null)[] | null;
  ListingProviders?: readonly (Partial<LiveTvListingsConfiguration> | null)[] | null;
};

export function liveTvOptions(properties: ConfigurationInput): LiveTvConfiguration;
export function liveTvOptions<Value extends null | undefined>(properties: Value): Value;
export function liveTvOptions(properties: ConfigurationInput | null | undefined): LiveTvConfiguration | null | undefined;
export function liveTvOptions(properties: ConfigurationInput | null | undefined) {
  return withDefaults(schema.roots.livetv.type, properties);
}
