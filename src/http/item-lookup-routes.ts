import { BindingError, booleanValue, guidValue, httpError, noContent, notFound, queryValue } from './binding.js';
import { remoteSearchBinding, bindSearchResult, remoteSearchTypes } from './item-lookup-binding.js';
import { remoteMetadataSearch, type RemoteLookupConfiguration, type RemoteLookupItem, type RemoteLookupLibrary, type RemoteLookupMetadata } from '../metadata/remote-lookup.js';
import { nonemptyId } from '../library/records.js';
import { clrTrim } from '../metadata/whitespace.js';
import { failureProperty } from '../core/operation-failure.js';
import { reviewedMediaWrite, type MediaRevisionEditor } from './reviewed-media-write.js';
import type { QueryValues } from './binding.js';
import type { JsonModelObject } from './json-model-binding.js';
import type { RouteContext, RouteParameters, RouteRegistrar } from './route-contracts.js';

function bindApplyQuery(query: QueryValues, params: RouteParameters) {
  const itemId = guidValue(params.itemId, 'itemId'), raw = queryValue(query, 'replaceAllImages');
  if (raw !== undefined && clrTrim(raw) === '') throw new BindingError('replaceAllImages', `The value '${raw}' is invalid.`);
  return { itemId, replaceAllImages: booleanValue(raw, 'replaceAllImages', true) };
}

interface LookupMetadata extends RemoteLookupMetadata {
  applySearchResult(itemId: string, body: JsonModelObject, options: {
    replaceAllImages: boolean; signal: AbortSignal; verify?: () => Promise<void>;
  }): unknown;
}

export interface ItemLookupServices {
  library?: RemoteLookupLibrary;
  metadata?: LookupMetadata;
  metadataEditor?: MediaRevisionEditor & { externalIdInfos(item: RemoteLookupItem): readonly { Name: unknown; Key: unknown; Type?: unknown }[] };
  configuration?: RemoteLookupConfiguration;
}

export function registerItemLookupRoutes(add: RouteRegistrar, services: ItemLookupServices) {
  const { library, metadata, metadataEditor } = services;
  if (!library) return;
  const policy = ['Default', 'RequiresElevation'];
  const withItem = async (id: string | undefined, context: Pick<RouteContext, 'auth'>, action: (item: RemoteLookupItem) => unknown) => {
    if (id === undefined || !nonemptyId(id)) throw httpError(400, "Guid can't be empty");
    let item;
    try { item = await library.getItemRecord(id, { user: context.auth.User }); }
    catch (error) { if (failureProperty(error, 'status') === 404) return notFound(); throw error; }
    return action(item);
  };
  add('GET', '/Items/{itemId}/ExternalIdInfos', context => withItem(guidValue(context.params.itemId, 'itemId'), context, item => {
    if (!metadataEditor) throw httpError(501, 'External metadata identities are not configured.');
    return metadataEditor.externalIdInfos(item).map(({ Name, Key, Type }) => ({ Name, Key, Type: Type ?? undefined }));
  }), { policy });
  for (const type of remoteSearchTypes) {
    add('POST', '/Items/RemoteSearch/' + type, ({ body, signal, auth }) => remoteMetadataSearch(type, body,
      { library, metadata, configuration: services.configuration, user: auth.User, signal }),
    { ...(type === 'Person' ? { policy } : {}), body: true, bodyParameter: 'query', abortOnDisconnect: true, ...remoteSearchBinding(type) });
  }
  add('POST', '/Items/RemoteSearch/Apply/{itemId}', context => {
    const { itemId, replaceAllImages } = context.queryInput;
    return withItem(itemId, context, async item => {
      if (!metadata) throw httpError(501, 'Metadata identification requires configured storage.');
      const review = reviewedMediaWrite(metadataEditor, context, itemId);
      await metadata.applySearchResult(item.Id, context.body, { replaceAllImages, signal: context.signal, verify: review?.check });
      return noContent();
    });
  }, { policy, body: true, bodyParameter: 'searchResult', bodyType: 'MediaBrowser.Model.Providers.RemoteSearchResult',
    bindBody: bindSearchResult, bindQuery: bindApplyQuery });
}
