import { liveTvSignalPositions, validateLiveTvExtension, type LiveTvExtensionKind } from '@mediamanager/plugin-sdk/live-tv/contract';

interface ActivationContext {
  options: {
    closed?(): unknown;
    deviceProfiles?: readonly string[];
    invoke(kind: LiveTvExtensionKind, method: string, args: unknown[]): unknown;
  };
  own(close: () => unknown): unknown;
  register(kind: LiveTvExtensionKind, extension: object): Promise<unknown>;
}

export async function activate(context: ActivationContext) {
  context.own(() => context.options.closed?.());
  for (const kind of Object.keys(liveTvSignalPositions) as LiveTvExtensionKind[]) {
    const value: Record<string, unknown> = { type: 'controlled-' + kind, name: 'Controlled ' + kind };
    if (kind === 'listings') value.artworkHosts = ['artwork.example'];
    else if (context.options.deviceProfiles) value.deviceProfiles = context.options.deviceProfiles;
    for (const method of Object.keys(liveTvSignalPositions[kind])) {
      value[method] = (...args: unknown[]) => context.options.invoke(kind, method, args);
    }
    value.unmanagedOpen = () => { throw new Error('An unmanaged callback escaped the declared interface.'); };
    validateLiveTvExtension(kind, value);
    await context.register(kind, Object.freeze(value));
  }
}
