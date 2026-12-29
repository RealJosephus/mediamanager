import { HttpResult, httpError, noContent } from './binding.js';
import { configurationCheck, configurationSnapshot, entityTag, resourceSnapshot } from './configuration-revision.js';
import { embyConfiguration, saveEmbyConfiguration } from './emby-configuration.js';
import { codecDefaults, codecEditor, embyEncodingConfiguration, embyEncodingUpdate, toneEditor, toneOptions,
  updateCodec, updateTone, videoCodecs } from './emby-encoding.js';
import type { VideoCapabilities } from '../media-execution/video-hardware.js';
import { availableRecordingOptions, bindRecordingConfiguration, embyRecordingConfiguration,
  resolveRecordingConfiguration, type RecordingLibraryServices } from './emby-recording-folders.js';
import { bindServerConfiguration, defaultMetadataOptions, serverConfigurationDto } from './server-configuration-binding.js';
import { namedConfigurationBody, namedConfigurationDto } from './named-configuration-binding.js';
import { namedConfigurationRoots, type NamedConfigurationStore } from '../core/named-configuration-store.js';
import type { ConfigurationValues } from '../core/configuration-contract.js';
import type { LiveTvConfigurationAccess } from '../core/live-tv-configuration-store.js';
import type { ServerConfigurationStore } from '../core/server-configuration-store.js';
import type { OutboundProxyStore } from '../network/outbound-proxy.js';
import type { RouteBindingContext, RouteContext, RouteRegistrar } from './route-contracts.js';

interface ConfigurationRouteServices extends RecordingLibraryServices {
  configuration: Readonly<ConfigurationValues>;
  outboundProxy?: OutboundProxyStore;
  configurationStore?: Pick<ServerConfigurationStore, 'replaceConfiguration'>;
  liveTv?: LiveTvConfigurationAccess;
  mediaEncoder?: { readonly ready: boolean; readonly capabilities: VideoCapabilities };
  namedConfiguration?: Pick<NamedConfigurationStore, 'getConfiguration' | 'saveConfiguration'>;
}

function configurationRequest<T>(bindNative: (body: unknown, source: string) => T) {
  return (body: unknown, source: string, { embyClient }: RouteBindingContext) => embyClient
    ? { emby: true as const, value: body }
    : { emby: false as const, value: bindNative(body, source) };
}

export function registerConfigurationRoutes(add: RouteRegistrar, services: ConfigurationRouteServices) {
  const { configurationStore, liveTv, namedConfiguration, outboundProxy } = services;
  // The controller's default authorization also applies to elevated actions.
  const elevated = ['Default', 'RequiresElevation'];
  if (outboundProxy) {
    const scope = 'outbound-proxy';
    const paths = ['/System/Configuration/OutboundProxy', '/jellyfin/System/Configuration/OutboundProxy'] as const;
    add('GET', paths, ({ request }) => {
      const { value, revision } = outboundProxy.snapshot;
      return resourceSnapshot(request, scope, value, revision);
    }, { policy: elevated, corsExposeHeaders: ['ETag'] });
    add('POST', paths, async ({ request, body }) => {
      const revision = await outboundProxy.save(body, configurationCheck<string>(request, scope, current => current));
      return new HttpResult(204, undefined, { headers: {
        ETag: entityTag(request, scope, revision), 'Cache-Control': 'private, no-store'
      } });
    }, { policy: elevated, body: true, bodyDocument: true, bodyType: 'OutboundProxyUpdate', corsExposeHeaders: ['ETag'] });
  }
  // ConfigurationController.GetConfiguration uses ordinary authentication.
  // Runtime-only network/path helpers do not belong to ServerConfiguration.
  let pending = Promise.resolve();
  function serialize(operation: () => Promise<void>) {
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  }
  function rejectEmbyCondition(request: RouteContext['request']) {
    if (request.headers['if-match'] !== undefined) throw new HttpResult(412);
  }
  add('GET', '/System/Configuration', async context => configurationSnapshot(context, 'server',
    context.embyClient && (context.auth.IsAdministrator || context.auth.IsApiKey)
      ? await embyConfiguration(services) : serverConfigurationDto(services.configuration)), { corsExposeHeaders: ['ETag'] });
  const bindServer = configurationRequest(bindServerConfiguration);
  add<'/System/Configuration', ReturnType<typeof bindServer>>('POST', '/System/Configuration', async context => {
    const request = context.body;
    if (request.emby) {
      rejectEmbyCondition(context.request);
      await serialize(() => saveEmbyConfiguration(services, request.value, false));
    } else {
      if (!configurationStore) throw httpError(503, 'Server configuration persistence is unavailable.');
      const check = configurationCheck(context.request, 'server', serverConfigurationDto);
      await serialize(() => configurationStore.replaceConfiguration(request.value, check));
    }
    return noContent();
  }, { policy: elevated, body: true, bodyParameter: 'configuration',
    bodyType: 'MediaBrowser.Model.Configuration.ServerConfigurationDto',
    bindBody: bindServer });
  add('POST', '/System/Configuration/Partial', async context => {
    rejectEmbyCondition(context.request);
    await serialize(() => saveEmbyConfiguration(services, context.body, true));
    return noContent();
  }, { policy: elevated, body: true });
  add('GET', '/System/Configuration/MetadataOptions/Default', defaultMetadataOptions, { policy: elevated });
  if (liveTv) {
    add('GET', '/LiveTv/AvailableRecordingOptions', context => {
      if (!context.embyClient) throw new HttpResult(404);
      return availableRecordingOptions(services, context.signal);
    }, { policy: elevated });
    add('GET', '/System/Configuration/LiveTv', async context => {
      const current = await liveTv.getConfiguration();
      return context.embyClient ? embyRecordingConfiguration(services, current, context.signal)
        : configurationSnapshot(context, 'livetv', current);
    }, { policy: context => context.embyClient ? elevated : 'Default', corsExposeHeaders: ['ETag'] });
    add('POST', '/System/Configuration/LiveTv', async context => {
      const value = await resolveRecordingConfiguration(services, context.body, context.signal);
      await liveTv.saveConfiguration(value, 'livetv', configurationCheck(context.request, 'livetv', current => current));
      return noContent();
    }, { policy: elevated, body: true, bodyParameter: 'configuration',
      bodyType: 'MediaBrowser.Model.LiveTv.LiveTvOptionsDto', bindBody: bindRecordingConfiguration });
  }
  if (namedConfiguration) {
    const encoder = services.mediaEncoder;
    const capabilities = () => {
      if (!encoder?.ready) throw new HttpResult(503, 'The media encoder is not ready.');
      return encoder.capabilities;
    };
    const encoding = async () => {
      const current = await namedConfiguration.getConfiguration('encoding');
      if (!current) throw new HttpResult(503, 'Encoding configuration is unavailable.');
      return current;
    };
    const readScreens = {
      'CodecInformation/Video': videoCodecs, 'CodecConfiguration/Defaults': codecDefaults,
      ToneMapOptions: toneOptions, FullToneMapOptions: toneEditor, CodecParameters: codecEditor,
    };
    for (const [name, render] of Object.entries(readScreens)) {
      add('GET', '/Encoding/' + name, async ({ query }) => render(await encoding(), capabilities(), query), { policy: elevated });
    }
    for (const name of ['CodecParameters', 'FullToneMapOptions']) {
      add('POST', '/Encoding/' + name, async ({ query, body }) => {
        await serialize(async () => {
          const current = await encoding(), caps = capabilities();
          const next = name === 'CodecParameters' ? updateCodec(current, caps, query, body) : updateTone(current, caps, body);
          await namedConfiguration.saveConfiguration('encoding', next);
        });
        return noContent();
      }, { policy: elevated, body: true });
    }
    for (const key of namedConfigurationRoots) {
      const route = '/System/Configuration/' + key;
      const precondition = (request: RouteContext['request']) => configurationCheck(request, key,
        (current: ConfigurationValues | null) => current && namedConfigurationDto(key, current));
      add('GET', route, async context => {
        const configuration = await namedConfiguration.getConfiguration(key);
        if (configuration == null) throw new TypeError('Expected a named configuration object.');
        return configurationSnapshot(context, key, key === 'encoding' && context.embyClient
          ? embyEncodingConfiguration(configuration, encoder?.capabilities ?? {}) : namedConfigurationDto(key, configuration));
      }, { policy: context => key === 'encoding' && context.embyClient ? elevated : 'Default', corsExposeHeaders: ['ETag'] });
      if (key === 'encoding') {
        const model = namedConfigurationBody(key);
        const bindEncoding = configurationRequest(model.bindBody);
        add<typeof route, ReturnType<typeof bindEncoding>>('POST', route, async ({ body, request }) => {
          await serialize(async () => {
            if (!body.emby) return namedConfiguration.saveConfiguration(key, body.value, precondition(request));
            rejectEmbyCondition(request);
            const current = await encoding();
            await namedConfiguration.saveConfiguration(key, embyEncodingUpdate(current, body.value, encoder?.capabilities ?? {}));
          });
          return noContent();
        }, { policy: elevated, ...model, bindBody: bindEncoding });
        continue;
      }
      add('POST', route, async ({ body, request }) => {
        const save = () => namedConfiguration.saveConfiguration(key, body, precondition(request));
        if (key === 'network') await serialize(save);
        else await save();
        return noContent();
      }, { policy: elevated, ...namedConfigurationBody(key) });
    }
  }
}
