import { createHash } from 'node:crypto';
import { BindingError, booleanValue, noContent, queryValue } from './binding.js';
import { BinaryResult } from './binary-result.js';
import { bindListingsProviderInfo, bindSetChannelMapping, bindTunerHostInfo } from './live-tv-source-binding.js';
import { defaultListingsProviderInfo, type LiveTvSourcesService } from '../library/live-tv-sources-service.js';
import { clrTrim } from '../metadata/whitespace.js';
import type { LiveTvTunerService } from '../library/live-tv-tuner-service.js';
import type { QueryValues } from './binding.js';
import type { RouteRegistrar } from './route-contracts.js';

interface LiveTvSourceRouteServices {
  liveTvSources?: Pick<LiveTvSourcesService, 'saveTunerHost' | 'getTunerHosts' | 'getListingProviders' | 'getTunerHostTypes' | 'discoverTuners'
    | 'saveListingProvider' | 'getCountries' | 'setChannelMapping'> & {
      deleteTunerHost(id?: string | null): unknown;
      deleteListingsProvider(id?: string | null): unknown;
      getLineups(options?: { type?: string | null; id?: string | null; location?: string | null; country?: string | null }): unknown;
      getChannelMappingOptions(id?: string | null): unknown;
    };
  liveTvTuners?: Pick<LiveTvTunerService, 'resetTuner'>;
}

export function registerLiveTvSourceRoutes(add: RouteRegistrar, { liveTvSources, liveTvTuners }: LiveTvSourceRouteServices) {
  if (!liveTvSources) return;
  const elevated = { policy: 'RequiresElevation' }, access = { policy: 'LiveTvAccess' };
  const query = (context: { query: QueryValues }, name: string) => queryValue(context.query, name);
  const nullable = (context: { query: QueryValues }, name: string) => { const value = query(context, name); return value == null || clrTrim(value) === '' ? null : value; };
  add('GET', '/LiveTv/TunerHosts', () => liveTvSources.getTunerHosts(), elevated);
  add('GET', '/LiveTv/ListingProviders', () => liveTvSources.getListingProviders(), elevated);
  add('POST', '/LiveTv/TunerHosts', context => liveTvSources.saveTunerHost(context.body), {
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
      await liveTvSources.deleteTunerHost(sourceId(context));
      return noContent();
    }, elevated);
    add(method, '/LiveTv/ListingProviders' + suffix, async context => {
      await liveTvSources.deleteListingsProvider(sourceId(context));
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
      validateListings: booleanValue(query(context, 'validateListings'), 'validateListings', false),
      validateLogin: booleanValue(query(context, 'validateLogin'), 'validateLogin', false),
    });
  }, { ...elevated, body: true, bindBody: bindListingsProviderInfo, bodyParameter: 'listingsProviderInfo' });
  add('GET', '/LiveTv/ListingProviders/Lineups', context => liveTvSources.getLineups({ type: nullable(context, 'type'),
    id: nullable(context, 'id'), location: nullable(context, 'location'), country: nullable(context, 'country') }), access);
  add('GET', '/LiveTv/ListingProviders/SchedulesDirect/Countries', async () => {
    const bytes = await liveTvSources.getCountries();
    return BinaryResult.bytes(bytes, 'application/json');
  }, elevated);
  add('GET', '/LiveTv/ChannelMappingOptions', context => liveTvSources.getChannelMappingOptions(nullable(context, 'providerId')), elevated);
  add('POST', '/LiveTv/ChannelMappings', context => liveTvSources.setChannelMapping(context.body.ProviderId,
    context.body.TunerChannelId, context.body.ProviderChannelId), { ...elevated, body: true, bindBody: bindSetChannelMapping, bodyParameter: 'dto' });
}
