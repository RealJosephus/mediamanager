import resource from './resources/playback-body-schema.json' with { type: 'json' };
import { bindJsonModel, validateJsonModel, type JsonModelRule } from './json-model-binding.js';
import { isJsonModelObjectRule, readJsonModelResource } from './json-model-resource.js';

const { definitions, root: playback } = readJsonModelResource(resource.definitions, resource.playback);
export const playbackBodySchema = { definitions, playback };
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

export function validatePlaybackBody(body: unknown, source?: string | null) {
  return validateJsonModel(bindPlaybackBody(body, source), { schema: playbackBodySchema, root: playbackBodySchema.playback });
}
