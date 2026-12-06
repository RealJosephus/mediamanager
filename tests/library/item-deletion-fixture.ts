import { registerFixtureNfo } from '../helpers/installed-nfo.ts';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import type { WritableTestDouble } from '../helpers/test-double.ts';
import { testFileSystem } from '../storage/plugin-files.ts';
import { ExternalDataManager } from '../../src/library/external-data.js';
import { ItemCreationService } from '../../src/library/item-creation-service.js';
import { ItemDeletionService } from '../../src/library/item-deletion-service.js';
import { resolveOrdinaryVideoFile } from '../../src/library/video-file-resolver.js';
import { idKey } from '../../src/library/records.js';
import { setFolderChildren } from '../../src/library/folder-cache.js';
import { MetadataImageAssets } from '../../src/metadata/image-assets.js';
import { internalImagePath } from '../../src/metadata/image-paths.js';
import { decorateFixtureContext } from '../metadata/children-fixture.ts';
import { discoveryFixture } from './video-discovery-fixture.ts';
import { resolveDirectoryVideo } from './directory-video-fixture.ts';
import { seedNativeConstructorControl } from './directory-persistence-fixture.ts';

export const directoryDeletionInputs: typeof import('./fixtures/directory-video-delete-items/input.json') = JSON.parse(await readFile(new URL('./fixtures/directory-video-delete-items/input.json', import.meta.url), 'utf8'));

export async function itemDeletionFixture(t: import('node:test').TestContext, dialect: string, name = 'delete-movie-source-directory', nfo = false) {
  const sample = directoryDeletionInputs.find(sample => sample.name === name);
  assert.ok(sample, 'Missing directory deletion input ' + name);
  const value = await discoveryFixture(t, dialect, sample, { resolveFile: resolveOrdinaryVideoFile });
  const { fixture, loaded } = value;
  const externalData = loaded.videoVersionDiscovery?.externalData;
  assert.ok(externalData instanceof ExternalDataManager);
  await seedNativeConstructorControl(fixture, loaded, sample);
  if (nfo) {
    registerFixtureNfo(fixture.registry, { fileSystem: testFileSystem, vfs: fixture.vfs });
    const load = decorateFixtureContext(fixture.loadContext, context => { context.libraryOptions.MetadataSavers = ['Nfo']; });
    fixture.loadContext = (fixture.host as WritableTestDouble<typeof fixture.host>).loadContext = load;
  }
  const creator = new ItemCreationService(fixture);
  fixture.library.itemCreation = creator; creator.registerItem(loaded.parent!);
  fixture.library.itemDeletion = new ItemDeletionService({ ...fixture, itemCreation: creator,
    updates: fixture.host.updates, externalData,
    linkedChildReferences: { reroute: async () => {} }, now: () => fixture.now });
  t.after(() => creator.close());
  const resolved = await resolveDirectoryVideo(value, sample);
  await fixture.library.createItems(resolved, loaded.parent);
  setFolderChildren(loaded.parent!, resolved);
  const item = resolved[0], events: Array<string[]> = [];
  fixture.library.on('ItemRemoved', event => events.push(['removed', idKey(event.Item.Id)]));
  fixture.host.updates.on('ItemUpdated', event => events.push(['updated', idKey(event.Item.Id)]));
  const assets = new MetadataImageAssets({fileSystem: testFileSystem,  ...fixture, metadataPath: loaded.metadataPath, stateRoots: [loaded.dataPath!] });
  const marker = path.join(internalImagePath(item, loaded.metadataPath), 'delete-control.txt');
  await assets.write(marker, Buffer.from('internal deletion control'));
  return { ...value, creator, item, resolved, events, assets, marker, externalData };
}
