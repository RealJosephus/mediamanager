import { testDouble } from '../helpers/test-double.ts';
import type { NativeItemEntity } from '../../src/library/native-item-entity-contracts.js';
import { observationVariants } from '../helpers/observation-variants.ts';

import { failureProperty } from '../../src/core/operation-failure.js';

import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createMetadataContextLoader } from '../../src/library/metadata-context.js';
import { createNativeItemCohort } from '../../src/library/native-item-cohort.js';
import { setupChildrenFixture } from './children-fixture.ts';
import { testFileSystem } from '../storage/plugin-files.ts';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pluginFixture, fixturePackage } from '../plugins/fixture.ts';
import { imageSavePaths } from '../../src/metadata/image-paths.js';
import { collectMetadataContributions } from '../../src/plugins/metadata-context.js';

export const requiredValidationServices = ['postgres'];

const ownerId = '51be0000-0000-0000-0000-000000000001';
const firstId = '51be0000-0000-0000-0000-000000000002';
const lastId = '51be0000-0000-0000-0000-000000000003';
const missingId = '51be0000-0000-0000-0000-000000000004';
const options = { timeout: 60000 };

function failureValue(error: unknown): unknown {
  const errorFields = error as Record<string, unknown> & { errors: readonly unknown[] };
  if (error == null || typeof error !== 'object') return error;
  return Object.fromEntries(['message', 'code', 'status', 'statusCode', 'httpStatus', 'cause', 'errors']
    .filter(key => key in error).map(key => [key, key === 'errors' ? (failureProperty(error, 'errors') as unknown[]).map(failureValue)
      : key === 'cause' ? failureValue(errorFields.cause) : errorFields[key]] as const));
}

const aggregateValue = (primary: Error & { code: string; status: number; }, errors: (Error & { code: string; status: number; })[]) => ({ message: primary.message, cause: failureValue(primary),
  errors: errors.map(failureValue) });

async function deadline<Result>(work: Result) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Metadata context release did not settle.')), 15000);
    })]);
  } finally { clearTimeout(timer); }
}

async function setup(t: test.TestContext, extra = {}) {
  const fixture = await setupChildrenFixture(t);
  await fixture.seed({ target: 'owner', items: [
    { key: 'owner', type: 'Movie', Id: ownerId, Path: 'Z:\\ChildrenMetadata\\owner.mkv', Name: 'Owner' },
    { key: 'first', type: 'Video', Id: firstId, OwnerId: ownerId,
      Path: 'Z:\\ChildrenMetadata\\first.mkv', Name: 'First part' },
    { key: 'last', type: 'Video', Id: lastId, OwnerId: ownerId,
      Path: 'Z:\\ChildrenMetadata\\last.mkv', Name: 'Last part' },
  ] });
  const loadContext = createMetadataContextLoader({ ...fixture, fileSystem: testFileSystem, ...extra });
  return { ...fixture, loadContext };
}

test('independent context providers contribute only relative image copies for their active lifetime', options, async t => {
  const { host, root } = await pluginFixture(t);
  const source = await fixturePackage(root);
  await writeFile(path.join(source, 'index.js'), `export async function activate(context) {
    for (const folder of ['copies', 'more']) {
      await context.register('context', {
        async enrich(input, { signal }) {
          signal.throwIfAborted();
          if (!Object.isFrozen(input) || !Object.isFrozen(input.item) || !Object.isFrozen(input.mediaStreams) ||
              Object.keys(input).sort().join() !== 'item,mediaStreams' || input.item.Name !== 'Owner' ||
              'Path' in input.item || 'UserData' in input.item) throw new Error('Unexpected metadata context.');
          return {
            extraImagePaths(request) {
              if (Object.keys(request).sort().join() !== 'extension,index,type') throw new Error('Unexpected path input.');
              return [folder + '/item' + request.index + request.extension, 'Copies/item2.jpg', 'extrafanart/fanart1.jpg'];
            },
          };
        },
      });
    }
  }`);
  await host.install(source);
  const fixture = await setup(t, { contextExtensions: () => host.entries('context') });
  const before = await fixture.database.rows('BaseItems');
  await fixture.loadContext.withContext(ownerId, {}, async loaded => {
    const root = 'Z:\\ChildrenMetadata';
    const item = { Id: ownerId, Path: path.win32.join(root, 'owner.mkv'), Type: 'Movie' };
    const destinations = () => imageSavePaths(item, 'Backdrop', 2, 'image/jpeg', {
      saveLocally: true, configuration: { ImageSavingConvention: 'Compatible' }, extraImagePaths: loaded.extraImagePaths,
    });
    const original = path.win32.join(root, 'extrafanart', 'fanart1.jpg');
    assert.deepEqual(destinations(), [original, path.win32.join(root, 'copies', 'item2.jpg'), path.win32.join(root, 'more', 'item2.jpg')]);
    await host.setEnabled('fixture', false);
    assert.deepEqual(destinations(), [original]);
    await host.setEnabled('fixture', true);
    assert.deepEqual(destinations(), [original], 'a new activation cannot revive the previous callbacks');
    for (const name of ['../other.jpg', 'nested/../escape.jpg', '/root.jpg', 'C:/image.jpg', 'copy\\image.jpg',
      'nested//image.jpg', 'CON.jpg', 'actual.xml', 'bad./image.jpg']) {
      const paths = await collectMetadataContributions(loaded.item, [], [{ enrich: () => ({ extraImagePaths: () => [name] }) }]);
      assert.throws(() => paths!({ type: 'Backdrop', index: 2, extension: '.jpg', folder: '/media' }), name);
    }
  });
  assert.deepEqual(await fixture.database.rows('BaseItems'), before);
});

test('postgres: concurrent context disposal and its scope await the actual state release', options, async t => {
  const fixture = await setup(t);
  const before = await fixture.database.rows('BaseItems');
  const started = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  const load = fixture.library.load.bind(fixture.library);
  fixture.library.load = async (...args) => {
    const state = await load(...args), dispose = state.dispose.bind(state);
    state.dispose = async settings => { started.resolve(); await gate.promise; await dispose(settings); };
    return state;
  };
  let first, second, secondSettled = false, scopeSettled = false;
  const work = fixture.loadContext.withScope(async () => {
    const loaded = await fixture.loadContext(ownerId);
    first = loaded.dispose();
    second = loaded.dispose();
    void (second as { then: (arg1: () => void, arg2: () => void) => unknown }).then(() => { secondSettled = true; }, () => { secondSettled = true; });
  });
  void work.then(() => { scopeSettled = true; }, () => { scopeSettled = true; });
  try {
    await deadline(started.promise);
    await setImmediate();
    assert.equal(secondSettled, false, 'A second disposer must await the active release.');
    assert.equal(scopeSettled, false, 'The scope must retain a context until its release has finished.');
    gate.resolve();
    await deadline(Promise.all([work, first, second]));
    assert.deepEqual(await fixture.database.rows('BaseItems'), before);
  } finally {
    gate.resolve();
    fixture.library.load = load;
    await Promise.allSettled([work, first, second]);
  }
});

test('postgres: context cleanup attempts both state and relation release and retains both failures', options, async t => {
  const fixture = await setup(t);
  const before = await fixture.database.rows('BaseItems');
  const stateFailure = Object.assign(new Error('Controlled state release failure'), { code: 'state-release', status: 503 });
  const relationFailure = Object.assign(new Error('Controlled relation release failure', {
    cause: Object.assign(new Error('Connection closed during release'), { code: 'ECONNRESET' }),
  }), { code: 'relation-release', status: 503 });
  const load = fixture.library.load.bind(fixture.library);
  const flush = fixture.linkedChildren.flushReleases.bind(fixture.linkedChildren);
  let releasedState = false, backgroundCohort: Awaited<ReturnType<typeof createNativeItemCohort>> | undefined;
  fixture.library.load = async (...args) => {
    const state = await load(...args), dispose = state.dispose.bind(state);
    state.dispose = async settings => {
      await dispose(settings);
      releasedState = true;
      if (backgroundCohort) await fixture.linkedChildren.queueOwnedRelease(() => backgroundCohort!.release());
      throw stateFailure;
    };
    return state;
  };
  fixture.linkedChildren.flushReleases = async settings => {
    await flush(settings);
    // Fail this context's direct flush. Independently owned cohorts drain on
    // their admitted SQL session and must retain their ordinary cleanup path.
    if (releasedState && settings === undefined) throw relationFailure;
  };
  const loaded = await fixture.loadContext(ownerId);
  try {
    backgroundCohort = await createNativeItemCohort({ linkedChildren: fixture.linkedChildren });
    await backgroundCohort.capture(loaded.item, { ordinal: 1n });
    for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(async () => loaded.dispose(), (error: unknown) => {
      assert.deepEqual(failureValue(error), aggregateValue(stateFailure, [stateFailure, relationFailure]));
      return true;
    });
    await fixture.linkedChildren.flushOwnedReleases();
    assert.deepEqual(await fixture.database.rows('BaseItems'), before);
  } finally {
    fixture.library.load = load;
    fixture.linkedChildren.flushReleases = flush;
    await backgroundCohort?.release();
  }
  await fixture.loadContext.withContext(ownerId, {}, current => assert.equal(current.item.Name, 'Owner'));
});

for (const boundary of ['consumer', 'scope', 'load']) test(`postgres: ${boundary} failure survives metadata cleanup failure`, options, async t => {
  const primary = Object.assign(new Error('Controlled metadata operation failure', {
    cause: Object.assign(new Error('Controlled upstream failure'), { code: 'ECONNRESET' }),
  }), { code: 'metadata-operation', status: 502 });
  const cleanup = Object.assign(new Error('Controlled state cleanup failure'), { code: 'state-cleanup', status: 503 });
  const fixture = await setup(t, boundary === 'load' ? {
    contextExtensions: () => [{ enrich() { throw primary; } }],
  } : {});
  const before = await fixture.database.rows('BaseItems');
  const load = fixture.library.load.bind(fixture.library);
  fixture.library.load = async (...args) => {
    const state = await load(...args), dispose = state.dispose.bind(state);
    state.dispose = async settings => { await dispose(settings); throw cleanup; };
    return state;
  };
  try {
    const work = boundary === 'load' ? fixture.loadContext(ownerId)
      : boundary === 'scope' ? fixture.loadContext.withScope(async () => {
        await fixture.loadContext(ownerId); throw primary;
      }) : fixture.loadContext.withContext(ownerId, {}, () => { throw primary; });
    await assert.rejects(work, error => {
      assert.deepEqual(failureValue(error), aggregateValue(primary, [primary, cleanup]));
      return true;
    });
    assert.deepEqual(await fixture.database.rows('BaseItems'), before);
  } finally { fixture.library.load = load; }
});

test('postgres: partial metadata previews drain every successful context before preserving load and cleanup failures', options, async t => {
  const fixture = await setup(t);
  const parent = await fixture.loadContext(ownerId);
  const before = await fixture.database.rows('BaseItems');
  const primary = Object.assign(new Error('Controlled preview load failure'), { code: 'preview-load', status: 404 });
  const cleanup = Object.assign(new Error('Controlled preview cleanup failure'), { code: 'preview-cleanup', status: 503 });
  const lastReleasing = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  parent.videoVersionDiscovery!.previewOwnedParts = async () => [firstId, missingId, lastId].map(Id => testDouble<NativeItemEntity>({ Id }));
  parent.loadDraftContext = draft => {
    if (draft.Id === missingId) throw primary;
    return fixture.loadContext(draft.Id).then(child => {
      const dispose = child.dispose.bind(child);
      child.dispose = async () => {
        if (draft.Id === lastId) { lastReleasing.resolve(); await gate.promise; }
        await dispose();
        if (draft.Id === firstId) throw cleanup;
      };
      return child;
    });
  };
  let settled = false;
  const work = parent.previewOwnedPartContexts!();
  void observationVariants(work).then!(() => { settled = true; }, () => { settled = true; });
  try {
    await deadline(lastReleasing.promise);
    await setImmediate();
    assert.equal(settled, false, 'A failed preview must await the remaining successful context releases.');
    gate.resolve();
    await assert.rejects(deadline(work), error => {
      assert.deepEqual(failureValue(error), aggregateValue(primary, [primary, cleanup]));
      return true;
    });
    assert.deepEqual(await fixture.database.rows('BaseItems'), before);
  } finally {
    gate.resolve();
    await Promise.allSettled([work, parent.dispose()]);
  }
});
