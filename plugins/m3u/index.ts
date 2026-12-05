import { M3uTuner } from './tuner.js';
import type { M3uTunerOptions, M3uTunerServices } from './tuner.js';
import type { TunerActivationContext } from '../../src/plugins/tuner-provider-types.js';

export function validateConfiguration(configuration: object): void {
  if (Object.keys(configuration).length) throw new TypeError('M3U tuner settings belong to the shared Live TV configuration.');
}
export async function activate(context: TunerActivationContext<M3uTunerOptions, M3uTuner>) {
  validateConfiguration(context.getConfiguration());
  const options: M3uTunerOptions = Object.create(context.options, {
    cachePath: { get: () => context.options.cachePath ?? context.paths.cachePath ?? context.cachePath },
    logger: { get: () => context.options.logger ?? context.logger },
  });
  const tuner = new M3uTuner(options);
  context.own(() => tuner.close());
  await context.register('tuner', tuner);
  return { connect: (services?: M3uTunerServices) => tuner.connect(services) };
}
