import { createHash } from 'node:crypto';
import { BindingError, booleanValue, integerValue, noContent, notFound, queryValue } from './binding.js';
import { BinaryResult } from './binary-result.js';
import { configurationCheck } from './configuration-revision.js';
import type { LiveTvCheck } from '../core/live-tv-configuration-store.js';
import { bindListingsProviderInfo, bindManagedChannelMapping, bindSetChannelMapping, bindTunerHostInfo } from './live-tv-source-binding.js';
import { escapeXml } from '../core/xml.js';
import type { LiveTvChannelManagement } from '../library/live-tv-channel-management.js';
import { defaultListingsProviderInfo, type LiveTvSourcesService } from '../library/live-tv-sources-service.js';
import { clrTrim } from '../metadata/whitespace.js';
import type { LiveTvTunerService } from '../library/live-tv-tuner-service.js';
import type { QueryValues } from './binding.js';
import type { RouteBodyBinder, RouteContext, RouteRegistrar } from './route-contracts.js';
import type { PluginHost } from '../plugins/host.js';

interface LiveTvSourceRouteServices {
  plugins?: Pick<PluginHost, 'listingSetupPages'>;
  liveTvSources?: Pick<LiveTvSourcesService, 'saveTunerHost' | 'getTunerHosts' | 'getListingProviders' | 'getTunerHostTypes' | 'getDefaultTunerHost' | 'discoverTuners'
    | 'saveListingProvider' | 'getCountries' | 'setChannelMapping'> & {
      deleteTunerHost(id?: string | null, check?: LiveTvCheck): unknown;
      deleteListingsProvider(id?: string | null, check?: LiveTvCheck): unknown;
      getLineups(options?: { type?: string | null; id?: string | null; location?: string | null; country?: string | null }): unknown;
      getChannelMappingOptions(id?: string | null): unknown;
    };
  liveTvTuners?: Pick<LiveTvTunerService, 'resetTuner'>;
  liveTvManagement?: Pick<LiveTvChannelManagement, 'list' | 'detail' | 'update' | 'map'>;
}

// Emby Web interpolates guide labels directly into list and option markup.
function managedChannel(row: Awaited<ReturnType<LiveTvChannelManagement['update']>>) {
  return { ...row, ListingsChannelName: row.ListingsChannelName && escapeXml(row.ListingsChannelName),
    ListingsChannelNumber: row.ListingsChannelNumber && escapeXml(row.ListingsChannelNumber) };
}

export function registerLiveTvSourceRoutes(add: RouteRegistrar, { liveTvSources, liveTvTuners, liveTvManagement, plugins }: LiveTvSourceRouteServices) {
  if (!liveTvSources) return;
  const elevated = { policy: 'RequiresElevation' }, access = { policy: 'LiveTvAccess' };
  const condition = (context: Pick<RouteContext, 'request'>) => configurationCheck(context.request, 'livetv', value => value);
  const query = (context: { query: QueryValues }, name: string) => queryValue(context.query, name);
  const nullable = (context: { query: QueryValues }, name: string) => { const value = query(context, name); return value == null || clrTrim(value) === '' ? null : value; };
  add('GET', '/LiveTv/TunerHosts', () => liveTvSources.getTunerHosts(), elevated);
  const setup = () => {
    const available = new Map<string, { Id: string; Name: string; SetupUrl: string }>();
    for (const [key, { type, name, page }] of plugins?.listingSetupPages() ?? []) {
      // The Web picker inserts the name and ID directly into option markup.
      if (!/^[a-z0-9._-]+$/iu.test(type) || /[<>&"]/u.test(name)) continue;
      available.set(key, { Id: type, Name: name, SetupUrl: 'configurationpage?name=' + encodeURIComponent(page) });
    }
    return available;
  };
  add('GET', '/LiveTv/ListingProviders/Available', () => [...setup().values()], elevated);
  add('GET', '/LiveTv/ListingProviders', async context => {
    const rows = await liveTvSources.getListingProviders(), pages = setup();
    const channelId = context.embyClient && nullable(context, 'channelId');
    if (channelId && liveTvManagement) {
      const { providerIds } = await liveTvManagement.detail(channelId, context.signal);
      return rows.flatMap(row => {
        if (!row.Id || !providerIds.includes(row.Id)) return [];
        const page = row.Type && pages.get(row.Type.toLowerCase());
        return [{ Id: escapeXml(row.Id), Name: escapeXml(page ? page.Name : row.Type ?? ''),
          ListingsId: row.ListingsId || row.Id }];
      });
    }
    return rows.map(row => {
      const editor = row.Type && pages.get(row.Type.toLowerCase());
      return editor ? { ...row, Name: editor.Name, SetupUrl: editor.SetupUrl } : row;
    });
  }, elevated);
  add('GET', '/LiveTv/TunerHosts/Default/{type}', context => liveTvSources.getDefaultTunerHost(context.params.type), elevated);
  add('POST', '/LiveTv/TunerHosts', context => liveTvSources.saveTunerHost(context.body, { check: condition(context) }), {
    ...elevated, body: true, bindBody: bindTunerHostInfo, bodyParameter: 'tunerHostInfo',
  });
  for (const method of ['DELETE', 'POST'] as const) {
    const suffix = method === 'POST' ? '/Delete' : '';
    const sourceId = (context: { query: QueryValues }) => {
      const id = nullable(context, 'id');
      if (method === 'POST' && !id) throw new BindingError('id', 'The id field is required.');
      return id;
    };
    add(method, '/LiveTv/TunerHosts' + suffix, async context => {
      await liveTvSources.deleteTunerHost(sourceId(context), condition(context));
      return noContent();
    }, elevated);
    add(method, '/LiveTv/ListingProviders' + suffix, async context => {
      await liveTvSources.deleteListingsProvider(sourceId(context), condition(context));
      return noContent();
    }, elevated);
  }
  add('GET', '/LiveTv/TunerHosts/Types', () => liveTvSources.getTunerHostTypes(), access);
  for (const route of ['/LiveTv/Tuners/Discover', '/LiveTv/Tuners/Discvover']) add('GET', route,
    context => liveTvSources.discoverTuners(booleanValue(query(context, 'newDevicesOnly'), 'newDevicesOnly', false)), elevated);
  if (liveTvTuners) add('POST', '/LiveTv/Tuners/{tunerId}/Reset', async context => {
    const { tunerId } = context.params;
    if (!clrTrim(tunerId)) throw new BindingError('tunerId', 'The tunerId field is required.');
    await liveTvTuners.resetTuner(tunerId);
    return noContent();
  }, elevated);
  add('GET', '/LiveTv/ListingProviders/Default', () => defaultListingsProviderInfo(), access);
  add('POST', '/LiveTv/ListingProviders', context => {
    const password = nullable(context, 'pw');
    if (password !== null) context.body.Password = createHash('sha1').update(password, 'utf8').digest('hex');
    return liveTvSources.saveListingProvider(context.body, {
      check: condition(context),
      validateListings: booleanValue(query(context, 'validateListings'), 'validateListings', false),
      validateLogin: booleanValue(query(context, 'validateLogin'), 'validateLogin', false),
    });
  }, { ...elevated, body: true, bindBody: bindListingsProviderInfo, bodyParameter: 'listingsProviderInfo' });
  add('GET', '/LiveTv/ListingProviders/Lineups', context => liveTvSources.getLineups({ type: nullable(context, 'type'),
    id: nullable(context, 'id'), location: nullable(context, 'location'), country: nullable(context, 'country') }), access);
  add('GET', '/LiveTv/ListingProviders/SchedulesDirect/Countries', async () => {
    const bytes = await liveTvSources.getCountries('SchedulesDirect');
    return BinaryResult.bytes(bytes, 'application/json');
  }, elevated);
  add('GET', '/LiveTv/ChannelMappingOptions', async context => {
    const options = await liveTvSources.getChannelMappingOptions(nullable(context, 'providerId'));
    if (!context.embyClient || !options || typeof options !== 'object' || !('ProviderChannels' in options)
      || !Array.isArray(options.ProviderChannels)) return options;
    return { ...options, ProviderChannels: options.ProviderChannels.map(({ Name, Id }) => ({
      Name: escapeXml(Name || Id || ''), Id: escapeXml(Id ?? ''),
    })) };
  }, elevated);
  const bindMapping: RouteBodyBinder<ReturnType<typeof bindManagedChannelMapping>> = (body, source, binding) =>
    binding?.embyClient && liveTvManagement ? bindManagedChannelMapping(body) : bindSetChannelMapping(body, source);
  add('POST', '/LiveTv/ChannelMappings', async context => {
    const { ProviderId, TunerChannelId, ProviderChannelId } = context.body;
    if (context.embyClient && liveTvManagement) {
      return managedChannel(await liveTvManagement.map(TunerChannelId, ProviderId, ProviderChannelId, condition(context), context.signal));
    }
    return liveTvSources.setChannelMapping(ProviderId, TunerChannelId, ProviderChannelId, condition(context));
  }, { ...elevated, body: true, allowForm: 'emby', bodyParameter: 'dto', bindBody: bindMapping });
  if (!liveTvManagement) return;
  add('GET', '/LiveTv/Manage/Channels', async context => {
    if (!context.embyClient) return notFound();
    const start = integerValue(query(context, 'StartIndex'), 'StartIndex', 0);
    const limit = integerValue(query(context, 'Limit'), 'Limit');
    const status = nullable(context, 'ChannelMappingStatus');
    const mapped = ['AutoMapped', 'ManuallyMapped', 'Unmapped'].find(value => value.toLowerCase() === status?.toLowerCase());
    if (status && !mapped) throw new BindingError('ChannelMappingStatus', 'Invalid guide mapping status.');
    if (start < 0 || limit != null && limit < 0) throw new BindingError('StartIndex', 'Invalid channel window.');
    const result = await liveTvManagement.list({ start, limit, search: nullable(context, 'SearchTerm') ?? undefined,
      status: mapped, descending: query(context, 'SortOrder')?.toLowerCase() === 'descending' }, context.signal);
    return { ...result, Items: result.Items.map(managedChannel) };
  }, { ...elevated, abortOnDisconnect: true });
  add('POST', '/LiveTv/Manage/Channels/{id}/Disabled', async context => {
    if (!context.embyClient) return notFound();
    const disabled = booleanValue(query(context, 'Disabled'), 'Disabled');
    if (disabled === undefined) throw new BindingError('Disabled', 'A disabled state is required.');
    const management = nullable(context, 'ManagementId');
    if (!management) throw new BindingError('ManagementId', 'A management ID is required.');
    return managedChannel(await liveTvManagement.update(context.params.id, management, { disabled }, context.signal));
  }, elevated);
  add('POST', '/LiveTv/Manage/Channels/{id}/SortIndex', async context => {
    if (!context.embyClient) return notFound();
    const position = integerValue(query(context, 'NewIndex'), 'NewIndex');
    if (position === undefined) throw new BindingError('NewIndex', 'A channel position is required.');
    const management = nullable(context, 'ManagementId');
    if (!management) throw new BindingError('ManagementId', 'A management ID is required.');
    await liveTvManagement.update(context.params.id, management, { position }, context.signal);
    return noContent();
  }, elevated);
}
