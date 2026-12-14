import resource from './resources/playback-body-schema.json' with { type: 'json' };
import { bindJsonModel, validateJsonModel, type JsonModelRule, type JsonModelSchema } from './json-model-binding.js';
import type { RouteBindingContext } from './route-contracts.js';
import { isJsonModelObjectRule, readJsonModelResource } from './json-model-resource.js';

const { definitions, root: playback } = readJsonModelResource(resource.definitions, resource.playback);
export const playbackBodySchema = { definitions, playback };

// Keep the recorded Jellyfin schema immutable, including its enum and Boolean rejection paths.
export function withEmbyDeviceProfile(schema: JsonModelSchema): JsonModelSchema {
  const conditionName = 'MediaBrowser.Model.Dlna.ProfileCondition';
  const subtitleName = 'MediaBrowser.Model.Dlna.SubtitleProfile';
  const condition = schema.definitions[conditionName], subtitle = schema.definitions[subtitleName];
  const property = condition.fields.Property, method = subtitle.fields.Method;
  if (property.type !== 'enum' || method.type !== 'enum') throw new TypeError('Invalid playback enums');
  return { definitions: { ...schema.definitions,
    [conditionName]: { ...condition, fields: { ...condition.fields,
      IsRequired: { ...condition.fields.IsRequired, allowString: true },
      Property: { ...property, values: { ...property.values, ExtendedVideoSubType: 27 } },
    } },
    [subtitleName]: { ...subtitle, fields: { ...subtitle.fields,
      Method: { ...method, values: { ...method.values, VideoSideData: 5 } },
      Protocol: { type: 'string', clrType: 'System.String', nullable: true },
    } },
  } };
}
const embySchema = withEmbyDeviceProfile(playbackBodySchema);
export const playbackFields: Readonly<Partial<Record<string, JsonModelRule>>> =
  playbackBodySchema.definitions[playbackBodySchema.playback.reference].fields;
const deviceProfileRule = playbackFields.DeviceProfile;
if (!isJsonModelObjectRule(deviceProfileRule)) throw new TypeError('Invalid playback device profile rule.');
export const playbackDeviceProfileRule = deviceProfileRule;

export function bindPlaybackBody(body: unknown, source?: string | null) {
  return bindJsonModel(body, { schema: playbackBodySchema, root: playbackBodySchema.playback, source }) ?? {};
}

export function bindDeviceProfile(body: unknown, source?: string | null) {
  return bindJsonModel(body, { schema: playbackBodySchema, root: playbackDeviceProfileRule, source });
}

export function validatePlaybackBody(body: unknown, source?: string | null, context?: RouteBindingContext) {
  const schema = context?.embyClient ? embySchema : playbackBodySchema;
  return validateJsonModel(bindJsonModel(body, { schema, root: playback, source }), { schema, root: playback });
}
