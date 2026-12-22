import { BindingError, noContent, notFound, queryValue, guidValue, booleanValue, httpError } from './binding.js';
import { enumName } from '../sessions/binding.js';
import { refreshLibraryTaskId } from '../tasks/index.js';
import { failureProperty } from '../core/operation-failure.js';
import { configurationCheck } from './configuration-revision.js';
import type { RouteAuthentication, RouteRegistrar } from './route-contracts.js';

const refreshModes = ['None', 'ValidationOnly', 'Default', 'FullRefresh'] as const;

function refreshMode(value: string | undefined, name: string): typeof refreshModes[number] {
  if (value === undefined) return 'None';
  if (!value.trim()) throw new BindingError(name, `The value '${value}' is invalid.`);
  let mode: typeof refreshModes[number] | number;
  try { mode = enumName(value,refreshModes); }
  catch { throw new BindingError(name, `The value '${value}' is not valid.`); }
  if (typeof mode === 'number') throw new BindingError(name, `The value '${value}' is invalid.`);
  return mode;
}

interface MetadataRefreshRequest {
  MetadataRefreshMode: typeof refreshModes[number];
  ImageRefreshMode: typeof refreshModes[number];
  ReplaceAllMetadata: boolean;
  ReplaceAllImages: boolean;
  RegenerateTrickplay: boolean;
  IsAutomated: boolean;
  ForceSave?: boolean;
  RemoveOldMetadata?: boolean;
}
interface MetadataRouteServices {
  library: { getItemRecord(id: string, options?: { user?: RouteAuthentication['User'] }): Promise<{ Type: string }> };
  libraryScanner?: { capabilities?: { completeLibraryScan?: boolean } };
  tasks?: { cancelIfRunningAndQueue?(id: string): unknown };
  metadataEditor?: {
    admitRefresh?(id: string, options: { user?: RouteAuthentication['User'] }, verify: (revision: unknown) => void,
      submit: () => void): Promise<void>;
  };
  metadata?: {
    trickplay?: object | null;
    validateRefresh(item: { Type: string }, options: MetadataRefreshRequest): unknown;
    queue(id: string, options: MetadataRefreshRequest, priority: number): unknown;
  };
  onError?(error: unknown): unknown;
}

export function registerMetadataRoutes(add: RouteRegistrar, { library, libraryScanner, tasks, metadata, metadataEditor, onError = () => {} }: MetadataRouteServices) {
  const report = (error: unknown) => {
    try { void Promise.resolve(onError(error)).catch(() => {}); }
    catch { /* Background reporting cannot change the HTTP response. */ }
  };
  add('POST', '/Library/Refresh', () => {
    if (!libraryScanner) throw httpError(501, 'Library scanning requires configured storage.');
    if (libraryScanner.capabilities?.completeLibraryScan !== true) {
      throw httpError(501, 'Complete library scanning is not implemented.');
    }
    if (!tasks?.cancelIfRunningAndQueue) throw httpError(501, 'The RefreshLibrary task is not configured.');
    try { void Promise.resolve(tasks.cancelIfRunningAndQueue(refreshLibraryTaskId)).catch(report); }
    catch (error) { report(error); }
    return noContent();
  }, { policy: 'RequiresElevation' });

  add('POST', '/Items/{itemId}/Refresh', async context => {
    const itemId = guidValue(context.params.itemId,'itemId');
    if (itemId === undefined) throw new BindingError('itemId', `The value '${context.params.itemId}' is not valid.`);
    const query = (name: string) => queryValue(context.query,name);
    const boolean = (name: string) => {
      const value = query(name);
      if (value !== undefined && !value.trim()) throw new BindingError(name, `The value '${value}' is invalid.`);
      return booleanValue(value,name,false);
    };
    const options: MetadataRefreshRequest = {
      MetadataRefreshMode: refreshMode(query('metadataRefreshMode'),'metadataRefreshMode'),
      ImageRefreshMode: refreshMode(query('imageRefreshMode'),'imageRefreshMode'),
      ReplaceAllMetadata: boolean('replaceAllMetadata'),
      ReplaceAllImages: boolean('replaceAllImages'),
      RegenerateTrickplay: boolean(context.embyClient && query('regenerateTrickplay') === undefined
        ? 'replaceThumbnailImages' : 'regenerateTrickplay'),
      IsAutomated: false,
    };
    let item;
    try { item = await library.getItemRecord(itemId,{user:context.auth.User}); }
    catch (error) { if (failureProperty(error, 'status') === 404) return notFound(); throw error; }
    options.ForceSave = options.MetadataRefreshMode === 'FullRefresh' || options.ImageRefreshMode === 'FullRefresh' || options.ReplaceAllMetadata || options.ReplaceAllImages;
    options.RemoveOldMetadata = options.ReplaceAllMetadata;
    if (!metadata) throw httpError(501,'Metadata refresh requires configured storage.');
    if (options.RegenerateTrickplay && !metadata.trickplay) throw httpError(501,'Trickplay generation requires configured media storage.');
    metadata.validateRefresh(item,options);
    // The native endpoint acknowledges a queued operation. Runtime shutdown drains it.
    const submit = () => {
      try { void Promise.resolve(metadata.queue(itemId,options,0)).catch(report); }
      catch (error) { report(error); }
    };
    const verify = !context.embyClient && configurationCheck(context.request, 'metadata/' + itemId, value => value);
    if (verify) {
      if (!metadataEditor?.admitRefresh) throw httpError(501, 'Conditional metadata refresh is not configured.');
      try { await metadataEditor.admitRefresh(itemId, { user: context.auth.User }, verify, submit); }
      catch (error) { if (failureProperty(error, 'status') === 404) return notFound(); throw error; }
    } else submit();
    return noContent();
  }, {policy:'RequiresElevation'});
}
