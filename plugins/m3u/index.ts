import { M3uTuner } from './tuner.js';
import type { M3uTunerOptions, M3uTunerServices } from './tuner.js';
import type { TunerActivationContext } from '@mediamanager/plugin-sdk/live-tv/tuner-provider-types';

export function validateConfiguration(configuration: object): void {
  if (Object.keys(configuration).some(key => key !== 'allowedPrivateOrigins')) throw new TypeError('M3U tuner settings belong to the shared Live TV configuration.');
  privateOrigins(configuration);
}
function privateOrigins(configuration: { allowedPrivateOrigins?: unknown }): string[] {
  const values = configuration.allowedPrivateOrigins ?? [];
  if (!Array.isArray(values)) throw new TypeError('M3U allowedPrivateOrigins must be an array.');
  return values.map(value => {
    if (typeof value !== 'string') throw new TypeError('Invalid M3U private HTTP origin.');
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new TypeError('Invalid M3U private HTTP origin.');
    }
    return url.origin;
  });
}
export async function activate(context: TunerActivationContext<M3uTunerOptions, M3uTuner>) {
  const configuration = context.getConfiguration();
  validateConfiguration(configuration);
  const options: M3uTunerOptions = Object.create(context.options, {
    allowedPrivateOrigins: { value: privateOrigins(configuration) },
    cachePath: { get: () => context.options.cachePath ?? context.paths.cachePath ?? context.cachePath },
    logger: { get: () => context.options.logger ?? context.logger },
  });
  const tuner = new M3uTuner(options);
  context.own(() => tuner.close());
  await context.register('tuner', tuner);
  context.onReady?.(capabilities => tuner.connect(capabilities as M3uTunerServices));
  return { configuration: { allowedPrivateOrigins: privateOrigins(configuration) } };
}
