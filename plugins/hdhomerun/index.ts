import { HdHomerunTuner } from './tuner.js';
import type { HdHomerunTunerOptions, HdHomerunTunerServices } from './tuner.js';
import type { TunerActivationContext } from '@mediamanager/plugin-sdk/live-tv/tuner-provider-types';

export function validateConfiguration(configuration: object): void {
  if (Object.keys(configuration).length) throw new TypeError('HDHomeRun tuner settings belong to the shared Live TV configuration.');
}
export async function activate(context: TunerActivationContext<HdHomerunTunerOptions, HdHomerunTuner>) {
  validateConfiguration(context.getConfiguration());
  const options: HdHomerunTunerOptions = Object.create(context.options, {
    cachePath: { get: () => context.options.cachePath ?? context.paths.cachePath ?? context.cachePath },
    logger: { get: () => context.options.logger ?? context.logger },
  });
  const tuner = new HdHomerunTuner(options);
  context.own(() => tuner.close()); await context.register('tuner', tuner);
  context.onReady?.(capabilities => tuner.connect(capabilities as HdHomerunTunerServices));
}
