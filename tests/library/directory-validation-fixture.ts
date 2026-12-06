import { fixtureArray, fixtureField, fixtureNumber, fixtureString } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';



import type { WritableTestDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { ResolverBatchContext, ResolverCandidateContext } from '../../src/library/directory-resolver-contracts.js';
import type { RefreshItem } from '../../src/metadata/provider-refresh-service.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile, utimes } from 'node:fs/promises';
import * as libraryModule from '../../src/library/index.js';
import { isNativeItemEntity } from '../../src/library/native-item-entity.js';
import type { NativeItemEntity } from '../../src/library/native-item-entity.js';
import type { MetadataExistingImageRow } from '../../src/metadata/images.js';
import type { MetadataPersistenceContext } from '../../src/metadata/persistence.js';
import { LibraryTaskScheduler } from '../../src/library/library-task-scheduler.js';
import { DirectoryItemResolverPipeline, folderNativeType } from '../../src/library/directory-item-resolver.js';
import { createVideoFileResolver, resolveOrdinaryVideoFile } from '../../src/library/video-file-resolver.js';
import { ItemCreationService } from '../../src/library/item-creation-service.js';
import { ItemDeletionService } from '../../src/library/item-deletion-service.js';
import { guid, idKey, dateText } from '../../src/library/records.js';
import { ResolvedItemLifecycleHost } from '../../src/library/resolved-item-lifecycle.js';
import { persistMetadata } from '../../src/metadata/persistence.js';
import { internalImagePath } from '../../src/metadata/image-paths.js';
import { ProviderRefreshService } from '../../src/metadata/provider-refresh-service.js';
import { setFolderChildren } from '../../src/library/folder-cache.js';
import { discoveryFixture, ordinal, projectDiscoveryOutcome } from './video-discovery-fixture.ts';
import { discoveryCancelled, discoveryFailureDetails } from './video-ignore-scenario.ts';
import { projectDirectoryItem, projectDirectoryResolution, resolveDirectoryVideo } from './directory-video-fixture.ts';
import { seedNativeConstructorControl, insertFailure, completeColumns } from './directory-persistence-fixture.ts';
import { ensureFixtureDirectory } from './ignore-file-fixture.ts';
import { nativeTextBytes } from '../../src/database/native-text.js';
import { nativeTextSql } from '../../src/database/native-text-sql.js';
import { projectStatePath } from './fixture-state-path.ts';

type Discovery = Awaited<ReturnType<typeof discoveryFixture>>;
type ValidationScanner = InstanceType<typeof libraryModule.FolderValidationService>['metadataScanner'];
interface ScannerControls {
  fixture: Discovery['fixture'];
  loaded: Discovery['loaded'];
  calls: Discovery['calls'];
  creator: ItemCreationService;
  scheduler: LibraryTaskScheduler<NativeItemEntity>;
}
type ScannerFactory = (controls: ScannerControls) => ValidationScanner;

interface ValidationControls {
  compare?: (actual: unknown, expected: unknown, message?: string | Error) => void;
  reconciliation?: boolean;
  onReroute?: (event: { fromId: unknown; toId: unknown; argumentsLength: number; fixture: Discovery['fixture'];
    creator: ItemCreationService; calls: Discovery['calls'] }) => unknown;
  onRefreshProgress?: (event: { Item: RefreshItem; Progress: number }) => void;
  reportProgress?: (value: unknown) => unknown;
  metadataScanner?: ValidationScanner | ScannerFactory;
}

function requirePersistenceContext<Context extends object>(context: Context): asserts context is Context & MetadataPersistenceContext {
  assert.ok('sortName' in context && typeof context.sortName === 'function', 'The actual metadata context has native sort naming.');
  assert.ok('item' in context && isNativeItemEntity(context.item), 'The actual metadata context owns a native item.');
}

export async function assertDirectoryValidation(t: import('node:test').TestContext, dialect: string,
  sample: Record<string, unknown> | undefined, expected: Record<string, unknown> | undefined, {
    compare = assert.deepEqual,
    reconciliation = false,
    onReroute,
    onRefreshProgress,
    reportProgress,
    metadataScanner,
  }: ValidationControls = {}) {
  const { FolderValidationService } = libraryModule;
  assert.equal(typeof FolderValidationService, 'function',
    'src/library/index.js must expose the production FolderValidationService boundary');

  const name = fixtureString(sample, 'name');
  const replacedPrimary = reconciliation && /-replace-primary(?:-delete-failure)?$/u.test(name);
  const refreshScopes: RefreshItem[] = [];
  let failureParentPath: ReturnType<typeof path.join>;
  const discoverySample = {
    ...sample, files: fixtureArray(sample, 'files').map(name => fixtureString(name)),
    expectedType: fixtureString(sample, 'expectedType'),
  };
  const value = await discoveryFixture(t, dialect, discoverySample, {
    captureDatabaseDeletes: false,
    captureMetadataEvents: !sample!.mutation,
    resolveFile: resolveOrdinaryVideoFile,
    // The native fault belongs to DirectoryService.GetFileSystemEntries for
    // the direct child. Raw multi-disc probes from a higher scope do not use
    // that controlled service and must not consume its failure first.
    shouldFailDirectory: () => !sample!.recordTraversal || fixtureField(refreshScopes.at(-1), 'Path') === failureParentPath
  }), { fixture, loaded, calls } = value;
  if (sample!.failDirectory) failureParentPath = path.join(loaded.parent!.Path!, path.dirname((sample!.failDirectory as string)));
  if (sample!.recordTraversal) fixture.configuration.LibraryScanFanoutConcurrency = 1;
  await seedNativeConstructorControl(fixture, loaded, sample!);
  for (const name of fixtureArray(fixtureValue(sample!, "directories"))) await ensureFixtureDirectory(fixture, '/discovery-write/discovery/' + name);
  if (sample!.parentLocked) {
    loaded.parent!.IsLocked = true;
    await fixture.database.update('BaseItems', { Id: loaded.parent!.Id }, { IsLocked: true });
  }

  // Native setup removes its unrelated parse-oracle owner immediately before
  // invoking ValidateChildren, while retaining the warm parent cache control.
  await fixture.database.delete('BaseItems', { Id: loaded.item.Id });
  await fixture.adapter.delete!('/discovery/primary.mkv');
  if (sample!.failInsert || sample!.failInsertAlternate || sample!.failLinks) await insertFailure(fixture, sample!);

  const registered = new Map<string, import('../../src/library/native-item-entity-contracts.js').NativeItemEntity>();
  const creator = new ItemCreationService({ ...fixture, registerItem: item => registered.set(idKey(item.Id), item) });
  fixture.library.itemCreation = creator;
  t.after(() => creator.close());
  const saveItems = creator.saveItems.bind(creator);
  creator.saveItems = async (items, options = {}) => {
    const batch = [...items];
    calls.push({ action: 'save', items: batch.map(item => projectDirectoryItem(item, fixture, sample!)),
      cancellable: Boolean(options.signal) });
    return saveItems(batch, options);
  };
  fixture.library.on('ItemAdded', event => calls.push({ action: 'event', kind: 'added', id: guid(event.Item.Id) }));
  fixture.library.on('ItemRemoved', event => calls.push({ action: 'event', kind: 'removed', id: guid(event.Item.Id) }));
  if (sample!.mutation) fixture.library.on('ItemUpdated', event => {
    calls.push({ action: 'event', kind: 'updated', id: guid(event.Item.Id), reason: event.UpdateReason });
    if (sample!.failEvent) throw new Error('Controlled item-updated observer failure');
  });

  const normalize = (candidate: import('../../src/library/directory-resolver-contracts.js').ResolverCandidate) => projectStatePath(candidate.identityPath, fixture.stateRoot);
  const video = createVideoFileResolver();
  const resolver = { ...video,
    async resolveMultiple(context: ResolverBatchContext) {
      calls.push({ action: 'multi', files: context.available.map(normalize),
        collectionType: context.collectionContext?.collectionType ?? null });
      return video.resolveMultiple(context);
    },
    async resolveDirectory(context: ResolverCandidateContext) {
      if (sample!.resolverFailure && context.candidate.identityPath.endsWith(`${path.sep}FilmB`)) {
        calls.push({ action: 'resolve', path: normalize(context.candidate) });
        const error = new Error(`Controlled second-child resolver ${sample!.resolverFailure} failure`);
        throw Object.assign(error, { code: sample!.resolverFailure });
      }
      const result = await video.resolveDirectory(context);
      calls.push({ action: 'resolve', path: normalize(context.candidate) });
      return result;
    },
    async resolveFile(context: ResolverCandidateContext) {
      calls.push({ action: 'resolve', path: normalize(context.candidate) });
      const result = await video.resolveFile(context);
      if (result == null) calls.push({ action: 'folder', path: normalize(context.candidate) });
      return result;
    }
  };
  const folder = { id: 'native-folder-dispatch', priority: 1000, nativeTypes: { [folderNativeType]: { isFolder: true } },
    resolveDirectory({ candidate }: { candidate: unknown }) { calls.push({ action: 'folder', path: normalize((candidate as import('../../src/library/directory-resolver-contracts.js').ResolverCandidate)) }); return null; } };
  const resolverErrors: Array<{ code: undefined | string; stack: undefined | string | Error; message: unknown }> = [] as Array<{ code: undefined | string; stack: undefined | string | Error; message: unknown; }>;
  const controller = new AbortController();
  const linkedChildReferences = { reroute: async (...args: unknown[]) => {
    await onReroute?.({ fromId: args[0], toId: args[1], argumentsLength: args.length, fixture, creator, calls });
  } };
  const deletionLinkedChildReferences = { reroute: async () => {} };
  const refreshes = new ProviderRefreshService(testDouble<{ onError?: (error: unknown) => unknown; }>({ onError: (error: { code: undefined | string; stack: undefined | string | Error; message: unknown; }) => resolverErrors.push(error) }));
  let traversalActive = false;
  refreshes.on('RefreshStarted', event => {
    if (traversalActive) {
      refreshScopes.push(event.Item);
      calls.push({ action: 'refresh-start', id: guid(event.Item.Id) });
    }
  });
  refreshes.on('RefreshCompleted', event => {
    if (traversalActive) {
      assert.equal(idKey(refreshScopes.pop()?.Id), idKey(event.Item.Id));
      calls.push({ action: 'refresh-complete', id: guid(event.Item.Id) });
    }
  });
  if (typeof onRefreshProgress === 'function') refreshes.on('RefreshProgress', onRefreshProgress);
  const updates = fixture.host.updates, images = fixture.host.images;
  if (sample!.mutation) (updates as WritableTestDouble<typeof updates>).library = fixture.library;
  if (reconciliation) {
    creator.registerItem(loaded.parent!);
    fixture.library.itemDeletion = new ItemDeletionService({ ...fixture, itemCreation: creator,
      updates, externalData: loaded.videoVersionDiscovery!.externalData,
      linkedChildReferences: deletionLinkedChildReferences, now: () => fixture.now });
    const deleteItems = fixture.library.itemDeletion.deleteItems.bind(fixture.library.itemDeletion);
    fixture.library.itemDeletion.deleteItems = async (idsPlan, scope, publishDeletedPage) => {
      const ids: string[] = [];
      let after = '';
      while (true) {
        const page = (await scope.database.client.query({
          text: `SELECT requested."Key" FROM (${idsPlan.text}) requested
            WHERE requested."Key" COLLATE "C" > $${idsPlan.values.length + 1} COLLATE "C"
            ORDER BY requested."Key" COLLATE "C" LIMIT 128`, values: [...idsPlan.values, after]
        })).rows;
        ids.push(...page.map(row => guid(row.Key)));
        if (page.length < 128) break;
        after = (page.at(-1)!.Key as string);
      }
      calls.push({ action: 'delete', ids });
      return deleteItems(idsPlan, scope, publishDeletedPage);
    };
    if (sample!.cancelFromCleanup) {
      const external = loaded.videoVersionDiscovery!.externalData, cleanup = external.deleteItemFiles.bind(external);
      external.deleteItemFiles = (item, options) => { controller.abort(); return cleanup(item, options); };
    }
  }
  const lifecycle = new ResolvedItemLifecycleHost({ store: fixture.store, loadContext: fixture.loadContext, updates, images });
  const resolverPipeline = new DirectoryItemResolverPipeline({ resolvers: [resolver, folder],
    programDataPath: fixture.stateRoot, configuration: fixture.configuration,
    onError: (error: { code: undefined | string; stack: undefined | string | Error; message: unknown; }) => resolverErrors.push(error) });
  const scheduler = new LibraryTaskScheduler<NativeItemEntity>({ configuration: fixture.configuration,
    runWorker: operation => fixture.store.runDetached(() => fixture.loadContext.withDetachedScope(operation)) });
  t.after(() => scheduler.close());
  const emptyScan = async () => ({ attemptedCount: 0, updatedCount: 0, providerFailures: 0, cancelled: false, errors: [] });
  const scanner = typeof metadataScanner === 'function'
    ? metadataScanner({ fixture, loaded, calls, creator, scheduler })
    : metadataScanner ?? { refreshAccessibleChildren: emptyScan, refreshContainer: emptyScan };
  const validation = new FolderValidationService({
    scheduler,
    store: fixture.store,
    library: fixture.library,
    itemCreation: creator,
    resolvedItemLifecycle: lifecycle,
    vfs: fixture.vfs,
    identityMap: fixture.identityMap,
    ignoreRule: fixture.ignoreRule,
    resolverPipeline,
    loadContext: fixture.loadContext,
    programDataPath: fixture.stateRoot,
    configurationDirectoryPath: path.join(fixture.stateRoot, 'config'),
    metadataConfiguration: { UseFileCreationTimeForDateAdded: !sample!.useResolveTime },
    configuration: fixture.configuration,
    refreshes,
    linkedChildReferences,
    metadataScanner: scanner,
    clock: () => fixture.now,
    onError: (error: { code: undefined | string; stack: undefined | string | Error; message: unknown; }) => resolverErrors.push(error)
  });
  let mutationItem: import('../../src/library/native-item-entity-contracts.js').NativeItemEntity | undefined, beforeItem: ReturnType<typeof projectDirectoryItem> | undefined;
  if (sample!.mutation) {
    await validation.validateChildren(loaded.parent, { collectionType: (sample!.collectionType as string), refreshChildMetadata: false });
    const Path = path.join(loaded.parent!.Path!, ((sample!.mutationPath ?? (fixtureValue(sample, "files", "0") as string) as string) as string));
    const nativeType = sample!.mutationType ? `MediaBrowser.Controller.Entities.${sample!.mutationType}`
      : `MediaBrowser.Controller.Entities.${sample!.expectedType === 'Movie' ? 'Movies.' : ''}${sample!.expectedType}`;
    const existing = await creator.getItemById(loaded.getNewItemId(Path, nativeType));
    assert.ok(existing, 'Warm production validation must create the matching native identity.');
    mutationItem = existing;
    if (sample!.warmNested) await validation.validateChildren(existing, {
      collectionType: (sample!.collectionType as string),
      refreshChildMetadata: false
    });
    for (const [field, value] of Object.entries(sample!.mutation)) existing[field] = ['AdditionalParts', 'LocalAlternateVersions'].includes(field)
      ? value?.map((name: string) => name == null || name === '' ? name : path.join(loaded.parent!.Path!, name)) ?? null : value;
    if (sample!.imageCase) {
      const imagePath = path.join(internalImagePath(existing, loaded.metadataPath), 'poster.png');
      assert.ok(imagePath.startsWith(fixture.stateRoot + path.sep));
      await mkdir(path.dirname(imagePath), { recursive: true });
      if (sample!.imageCase !== 'missing') {
        await writeFile(imagePath, Buffer.from('image control'));
        await utimes(imagePath, new Date('2025-01-03T04:05:06Z'), new Date('2025-01-03T04:05:06Z'));
      }
      existing.ImageInfos = [{ Path: imagePath, Type: 'Primary', DateModified: '2025-01-03T04:05:06.0000000Z',
        Width: sample!.imageCase === 'current' ? 320 : 0, Height: sample!.imageCase === 'current' ? 180 : 0,
        BlurHash: sample!.imageCase === 'current' ? 'control-hash' : null }];
    }
    await creator.saveItems([existing]);
    if (sample!.afterFiles) {
      for (const file of (sample!.files as unknown[])) if (!(sample!.afterFiles as Array<unknown>).includes(file)) await fixture.adapter.delete!('/discovery/' + file);
      for (const file of (sample!.afterFiles as Iterable<unknown>)) {
        await ensureFixtureDirectory(fixture, path.posix.dirname('/discovery-write/discovery/' + file));
        await fixture.adapter.write!('/discovery/' + file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('media control')]),
          { modified: '2025-01-03T04:05:06.0000000Z' });
      }
    }
    if (sample!.afterDirectories) for (const directory of (fixtureValue(sample, "directories") as Array<string>)
      .filter((value: string) => !(sample!.afterDirectories as Array<unknown>).includes(value))
      .toSorted((left: string, right: string) => right.split('/').length - left.split('/').length)) {
      await fixture.adapter.delete!('/discovery/' + directory, { recursive: true });
    }
    if (sample!.removeParentDirectory) await fixture.adapter.delete!('/discovery', { recursive: true });
    if (sample!.parentCycle) {
      await fixture.database.update('BaseItems', { Id: loaded.parent!.Id }, { ParentId: existing.Id });
      loaded.parent!.ParentId = existing.Id;
    }
    setFolderChildren(loaded.parent!, [existing]); loaded.parent!.UserData = [];
    const repositoryUpdate = updates.updateRepository.bind(updates);
    updates.updateRepository = (context, result, reason, options = {}) => repositoryUpdate(context, result, reason, { ...options,
      saverOperation: async () => {
        calls.push({ action: 'saver', id: guid(result.Item.Id), reason });
        if (sample!.cancelFromSaver) controller.abort();
        if (sample!.failSaver) throw Object.assign(new Error('Controlled metadata saver failure'), {
          code: 'invalid-operation'
        });
        return [];
      },
      persist: async (_updated, result, options) => {
        requirePersistenceContext(context);
        const versions = options.newVersions ?? [];
        assert.ok(isNativeItemEntity(result.Item));
        calls.push({ action: 'save', items: [result.Item, ...versions].map(item => projectDirectoryItem(item, fixture, sample!)),
          cancellable: Boolean(options.signal) });
        return persistMetadata(fixture.store, context, result, options);
      }
    });
    const projectImages = (rows: readonly MetadataExistingImageRow[]) => rows.map(image => ({ path: projectStatePath(image.Path, fixture.stateRoot), type: image.Type,
      dateModified: dateText(image.DateModified), width: image.Width, height: image.Height,
      blurHash: image.Blurhash == null ? null : Buffer.from(image.Blurhash).toString('utf8') }));
    const updateImages = images.updateImages.bind(images);
    images.updateImages = (context, rows, options = {}) => {
      if (!Object.hasOwn(options, 'forceUpdate')) calls.push({ action: 'images', id: guid(context.item.Id), force: false });
      return updateImages(context, rows, { ...options, persistImages: async rows => {
        calls.push({ action: 'save-images', id: guid(context.item.Id), images: projectImages(rows), cancellable: Boolean(options.signal) });
        return options.persistImages!(rows);
      } });
    };
    images.processor.getImageSize = async (_bytes, imagePath, options) => {
      assert.equal(options.signal, undefined, 'Native image work must not inherit the scan token.');
      calls.push({ action: 'image-size', path: projectStatePath(imagePath, fixture.stateRoot) });
      if (sample!.cancelFromImageSize) controller.abort();
      if (sample!.imageCase === 'dimensions-failure') throw new Error('Controlled image dimensions failure');
      return { Width: 320, Height: 180 };
    };
    images.processor.getImageBlurHash = async (_bytes, imagePath, size, options) => {
      assert.equal(options.signal, undefined);
      calls.push({ action: 'image-blur', path: projectStatePath(imagePath, fixture.stateRoot), width: size.Width, height: size.Height });
      if (sample!.imageCase === 'blur-failure') throw new Error('Controlled image blur failure');
      return 'control-hash';
    };
    if (sample!.failUpdate || sample!.failImageInsert) {
      const table = sample!.failImageInsert ? 'BaseItemImageInfos' : 'BaseItems', action = sample!.failImageInsert ? 'INSERT' : 'UPDATE';
      await fixture.database.client.query("CREATE FUNCTION validation_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Controlled existing validation failure'; END $$");
      await fixture.database.client.query(`CREATE TRIGGER validation_failure BEFORE ${action} ON "${table}" FOR EACH ROW EXECUTE FUNCTION validation_failure()`);
    }
    if (sample!.failDelete || sample!.failCreateAfterDelete) {
      const action = sample!.failDelete ? 'DELETE' : 'INSERT';
      await fixture.database.client.query("CREATE FUNCTION reconciliation_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Controlled child reconciliation failure'; END $$");
      await fixture.database.client.query(`CREATE TRIGGER reconciliation_failure BEFORE ${action} ON "BaseItems" FOR EACH ROW EXECUTE FUNCTION reconciliation_failure()`);
    }
    if (sample!.failSavedUpdatePath) {
      const failedPath = nativeTextBytes(path.join(loaded.parent!.Path!, (sample!.failSavedUpdatePath as string))).toString('hex');
      const savedDate = nativeTextBytes('0001-01-01T00:00:00.0000000Z').toString('hex');
      const sql = nativeTextSql(fixture.database.schemaName);
      await fixture.database.client.query("CREATE FUNCTION saved_version_update_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Controlled saved version update failure'; END $$");
      await fixture.database.client.query(`CREATE TRIGGER saved_version_update_failure BEFORE UPDATE ON "BaseItems" FOR EACH ROW
        WHEN (NEW."Path" = decode('${failedPath}','hex') AND
          ${sql.jsonTextBytes(sql.safeItemData('NEW."Type"','NEW."Data"'), "'DateLastSaved'")} <> decode('${savedDate}','hex'))
        EXECUTE FUNCTION saved_version_update_failure()`);
    }
    beforeItem = projectDirectoryItem(existing, fixture, sample!);
    calls.length = 0;
  }
  if (sample!.cancelled) controller.abort();
  let exception: ReturnType<typeof discoveryFailureDetails> | null = null;
  let resolved: import('../../src/library/native-item-entity-contracts.js').NativeItemEntity[] = [];
  traversalActive = true;
  value.activate();
  try {
    if (sample!.resolveOnly) resolved = await resolveDirectoryVideo(value, (sample as { parentLocked?: boolean; directories: unknown[]; entries?: string[]; collectionType: string; aggregateParent?: unknown; useResolveTime?: boolean; }));
    else await validation.validateChildren(loaded.parent, {
      collectionType: ((sample!.afterCollectionType ?? sample!.collectionType as undefined | null | string) as undefined | null | string),
      signal: sample!.cancelled || sample!.cancellable ? controller.signal : undefined,
      recursive: ((sample!.recursive ?? false as undefined | boolean) as undefined | boolean),
      refreshChildMetadata: ((sample!.refreshChildMetadata ?? false as undefined | boolean) as undefined | boolean),
      allowRemoveRoot: ((sample!.allowRemoveRoot ?? false as undefined | boolean) as undefined | boolean),
      reportProgress
    });
    if (sample!.repeatValidation) await validation.validateChildren(loaded.parent, {
      collectionType: (sample!.collectionType as string),
      recursive: ((sample!.recursive ?? false as undefined | boolean) as undefined | boolean),
      refreshChildMetadata: ((sample!.refreshChildMetadata ?? false as undefined | boolean) as undefined | boolean),
      allowRemoveRoot: ((sample!.allowRemoveRoot ?? false as undefined | boolean) as undefined | boolean),
      reportProgress
    });
  } catch (error) {
    if ((sample!.cancelled || sample!.cancelFromImageSize || sample!.cancelFromCleanup || sample!.cancelFromSaver)
      && discoveryCancelled(error, controller.signal)) assert.equal(controller.signal.aborted, true);
    else if (sample!.failSaver) {
      assert.equal(failureProperty(error, 'code'), 'invalid-operation');
      assert.match(failureProperty(error, 'message') as string, /Controlled metadata saver failure/u);
    }
    else if (sample!.parentCycle) {
      assert.equal(failureProperty(error, 'code'), 'invalid-operation');
      assert.match(failureProperty(error, 'message') as string, /Recursive datastructure/u);
    }
    else if (sample!.failSavedUpdatePath) {
      assert.match(failureProperty(error, 'message') as string, /Controlled saved version update failure/u);
      assert.ok(databaseFault((error as { code: string; })));
    }
    else if (replacedPrimary && (failureProperty(error, 'code') === '23503' || failureProperty(error, 'errcode') === 787)) {
      // The persisted relationship can block the native delete before a deletion trigger is reached.
    }
    else if (sample!.failDelete || sample!.failCreateAfterDelete) {
      assert.match(failureProperty(error, 'message') as string, /Controlled child reconciliation failure/u);
      assert.ok(databaseFault((error as { code: string; })));
    }
    else if (sample!.failUpdate || sample!.failImageInsert) {
      assert.match(failureProperty(error, 'message') as string, /Controlled existing validation failure/u);
      assert.ok(databaseFault((error as { code: string; })));
    }
    else if (sample!.failInsert || sample!.failInsertAlternate || sample!.failLinks) {
      assert.match(failureProperty(error, 'message') as string, /Controlled creation failure/u);
      assert.ok(databaseFault((error as { code: string; })));
    } else throw error;
    exception = discoveryFailureDetails(error!);
  }

  type Projection = Awaited<ReturnType<typeof projectDirectoryResolution>>;
  const actual: Omit<Projection, 'resolved'> & {
    resolved: Projection['resolved'] | null;
    images?: { id: string; itemId: string; imageType: unknown; path: string; dateModified: string | undefined; width: unknown; height: unknown; blurhash: string | null; }[];
    beforeItem?: typeof beforeItem;
    mutationLookup?: ReturnType<typeof projectDirectoryItem> | null;
    mutatedLive?: ReturnType<typeof projectDirectoryItem>;
  } = await projectDirectoryResolution(value, sample!, resolved, exception);
  if (!sample!.resolveOnly) actual.resolved = null;
  for (const row of actual.rows) {
    const expectedRow = ((fixtureValue(expected, "rows") as unknown[]).find((value) => fixtureValue(value, "id") === row.id) as { dateCreated?: unknown });
    if (expectedRow?.dateCreated === '$UTC_RESOLVE') {
      assert.equal(row.dateCreated, fixture.now, 'Stored Folder resolve UTC must use the supplied candidate clock.');
      row.dateCreated = '$UTC_RESOLVE';
    }
  }
  actual.ancestors = (await fixture.database.rows('AncestorIds')).map(row => ({
    itemId: guid(row.ItemId), parentItemId: guid(row.ParentItemId)
  })).sort((left, right) => ordinal(left.itemId, right.itemId) || ordinal(left.parentItemId, right.parentItemId));
  actual.providers = (await fixture.database.rows('BaseItemProviders')).map(row => ({
    itemId: guid(row.ItemId), providerId: row.ProviderId, providerValue: row.ProviderValue
  })).sort((left, right) => ordinal(left.itemId, right.itemId) || ordinal(left.providerId, right.providerId));
  const createdLookup = fixtureArray(expected, 'createdLookup');
  const save = fixtureArray(expected, 'calls').find(call => fixtureValue(call, 'action') === 'save');
  const savedItems = sample!.mutation ? createdLookup : save ? fixtureArray(save, 'items') : [];
  const savedIds = savedItems.map(item => ({ Id: fixtureString(item, 'id') }));
  actual.columns = await completeColumns(fixture, savedIds, sample!);
  actual.createdLookup = [];
  for (const expectedLookup of (fixtureValue(expected!, "createdLookup") as { id: string }[])) {
    const item = await creator.getItemById(expectedLookup.id);
    actual.createdLookup.push({ id: expectedLookup.id, item: item && projectDirectoryItem(item, fixture, sample!) });
  }
  if (sample!.mutation) {
    const imageRows = await fixture.database.rows('BaseItemImageInfos');
    assert.equal(new Set(imageRows.map(row => idKey(row.Id))).size, imageRows.length);
    assert.ok(imageRows.every(row => /^[a-f0-9]{32}$/u.test(idKey(row.Id)) && !/^0+$/u.test(idKey(row.Id))));
    actual.images = imageRows.map(row => {
      const imageType = fixtureNumber(row, 'ImageType');
      assert.ok(row.Blurhash == null || row.Blurhash instanceof Uint8Array, 'A persisted image hash is an optional BLOB.');
      return { id: '$IMAGE_GUID:' + guid(row.ItemId) + ':' + imageType,
        itemId: guid(row.ItemId), imageType, path: projectStatePath(fixtureString(row, 'Path'), fixture.stateRoot),
        dateModified: dateText(row.DateModified), width: row.Width, height: row.Height,
        blurhash: row.Blurhash == null ? null : Buffer.from(row.Blurhash).toString('base64') };
    }).sort((left, right) => ordinal(left.itemId, right.itemId) || left.imageType - right.imageType);
  }
  if (reconciliation) {
    (actual).beforeItem = beforeItem;
    const lookup = await creator.getItemById(mutationItem!.Id);
    actual.mutationLookup = lookup && projectDirectoryItem(lookup, fixture, sample!);
    (actual).mutatedLive = projectDirectoryItem(mutationItem!, fixture, sample!);
  }
  t.diagnostic(JSON.stringify({ name: sample!.name, signalAborted: controller.signal.aborted, exception,
    resolverErrors: resolverErrors.map(discoveryFailureDetails) }));
  assert.ok(expected);
  compare(projectDiscoveryOutcome(actual), projectDiscoveryOutcome({ ...expected, exception: expected.exception }));
  for (const error of resolverErrors) {
    if (sample!.resolverFailure) assert.equal(error.code, sample!.resolverFailure);
    else if (sample!.recursive && sample!.failDirectory) assert.equal(error.code, 'io');
    else if (sample!.recursive && sample!.cancelFromSaver) assert.equal(discoveryCancelled(error, controller.signal), true, error.stack);
    else assert.fail(String(error.stack ?? error.message));
  }
  return { fixture, validation, loaded, creator };
}

const databaseFault = (error: { code: string; }) => error.code === 'P0001';
