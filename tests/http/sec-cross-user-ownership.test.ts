import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { clearFolderChildIds } from '../../src/library/folder-cache.js';
import { idKey, MIN_DATE } from '../../src/library/records.js';
import { nativeGuid } from '../../src/users/native.js';
import { postgresTestRow } from '../database/postgres-fixture.ts';
import { createMetadataHttpFixture, metadataMovieId } from '../helpers/metadata-http-fixture.ts';
import { metadataHttpRequest } from '../helpers/metadata-http-request.ts';

export const requiredValidationServices = ['postgres'];

test('CI-07: cross-user ownership, restricted library visibility, recording deletion scope, and shared-device logout isolation', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const { runtime, database, request: adminRequest, programDataPath } = await createMetadataHttpFixture(t);
  const baseUrl = `http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`;
  const emptyId = nativeGuid('00000000-0000-0000-0000-000000000000');

  const publicLibId = nativeGuid('60910000-0000-0000-0000-000000000001');
  const secretLibId = nativeGuid('60910000-0000-0000-0000-000000000002');
  const secretSubfolderId = nativeGuid('60910000-0000-0000-0000-000000000003');
  const secretMovieId = nativeGuid('60910000-0000-0000-0000-000000000004');
  const secretSeriesId = nativeGuid('60910000-0000-0000-0000-000000000005');
  const secretEpisodeId = nativeGuid('60910000-0000-0000-0000-000000000006');
  const publicFolderId = nativeGuid('60910000-0000-0000-0000-000000000011');
  const secretFolderId = nativeGuid('60910000-0000-0000-0000-000000000012');
  const publicDir = path.join(programDataPath, 'movies');
  const secretDir = path.join(programDataPath, 'secret-library');
  const secretSubDir = path.join(secretDir, 'Sub');
  await mkdir(secretSubDir, { recursive: true });
  const secretMoviePath = path.join(secretSubDir, 'Secret.mkv');
  const secretEpisodePath = path.join(secretSubDir, 'SecretS01E01.mkv');
  await writeFile(secretMoviePath, 'secret-movie');
  await writeFile(secretEpisodePath, 'secret-episode');

  const aggregateRoot = await runtime.libraryScanHost!.getAggregateFolder();
  const userRoot = await runtime.libraryScanHost!.getUserRootFolder();
  const aggregateRootId = aggregateRoot.Id;
  const userRootId = userRoot.Id;
  if ((await database.rows('BaseItems', { where: { Id: aggregateRootId }, limit: 1 })).length === 0) {
    await database.insert('BaseItems', postgresTestRow('BaseItems', {
      Id: aggregateRootId, ChannelId: emptyId, Type: 'MediaBrowser.Controller.Entities.AggregateFolder',
      Name: 'Media Folders', CleanName: 'media folders', SortName: 'media folders', IsFolder: true, MediaType: 'Unknown',
      Path: aggregateRoot.Path, PresentationUniqueKey: idKey(aggregateRootId), Data: '{}',
      DateCreated: MIN_DATE, DateModified: MIN_DATE, DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE,
    }));
  }
  if ((await database.rows('BaseItems', { where: { Id: userRootId }, limit: 1 })).length === 0) {
    await database.insert('BaseItems', postgresTestRow('BaseItems', {
      Id: userRootId, ChannelId: emptyId, Type: 'MediaBrowser.Controller.Entities.UserRootFolder',
      Name: 'default', CleanName: 'default', SortName: 'default', IsFolder: true, MediaType: 'Unknown',
      Path: userRoot.Path, PresentationUniqueKey: idKey(userRootId), Data: '{}',
      DateCreated: MIN_DATE, DateModified: MIN_DATE, DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE,
    }));
  }

  await database.insertBatch('BaseItems', [
    postgresTestRow('BaseItems', {
      Id: publicFolderId, ChannelId: emptyId, ParentId: aggregateRootId, TopParentId: publicFolderId,
      Type: 'MediaBrowser.Controller.Entities.Folder', Name: 'movies', CleanName: 'movies', SortName: 'movies',
      Path: publicDir, IsFolder: true, MediaType: 'Unknown', PresentationUniqueKey: idKey(publicFolderId),
      Data: '{}', DateCreated: MIN_DATE, DateModified: MIN_DATE, DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE,
    }),
    postgresTestRow('BaseItems', {
      Id: secretFolderId, ChannelId: emptyId, ParentId: aggregateRootId, TopParentId: secretFolderId,
      Type: 'MediaBrowser.Controller.Entities.Folder', Name: 'secret-library', CleanName: 'secret-library', SortName: 'secret-library',
      Path: secretDir, IsFolder: true, MediaType: 'Unknown', PresentationUniqueKey: idKey(secretFolderId),
      Data: '{}', DateCreated: MIN_DATE, DateModified: MIN_DATE, DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE,
    }),
    postgresTestRow('BaseItems', {
      Id: publicLibId, ChannelId: emptyId, ParentId: userRootId, TopParentId: publicLibId,
      Type: 'MediaBrowser.Controller.Entities.CollectionFolder', Name: 'Public Movies', CleanName: 'public movies', SortName: 'public movies',
      Path: path.join(programDataPath, 'root', 'default', 'Public Movies'), IsFolder: true, MediaType: 'Unknown', PresentationUniqueKey: idKey(publicLibId),
      Data: JSON.stringify({ CollectionType: 'movies', PhysicalLocationsList: [publicDir], PhysicalFolderIds: [publicFolderId] }),
      DateCreated: MIN_DATE, DateModified: MIN_DATE, DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE,
    }),
    postgresTestRow('BaseItems', {
      Id: secretLibId, ChannelId: emptyId, ParentId: userRootId, TopParentId: secretLibId,
      Type: 'MediaBrowser.Controller.Entities.CollectionFolder', Name: 'Secret Library', CleanName: 'secret library', SortName: 'secret library',
      Path: path.join(programDataPath, 'root', 'default', 'Secret Library'), IsFolder: true, MediaType: 'Unknown', PresentationUniqueKey: idKey(secretLibId),
      Data: JSON.stringify({ CollectionType: 'movies', PhysicalLocationsList: [secretDir], PhysicalFolderIds: [secretFolderId] }),
      DateCreated: MIN_DATE, DateModified: MIN_DATE, DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE,
    }),
    postgresTestRow('BaseItems', {
      Id: secretSubfolderId, ChannelId: emptyId, ParentId: secretFolderId, TopParentId: secretFolderId,
      Type: 'MediaBrowser.Controller.Entities.Folder', Name: 'Secret Subfolder', CleanName: 'secret subfolder', SortName: 'secret subfolder',
      Path: secretSubDir, IsFolder: true, MediaType: 'Unknown', PresentationUniqueKey: idKey(secretSubfolderId),
      Data: '{}', DateCreated: MIN_DATE, DateModified: MIN_DATE, DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE,
    }),
    postgresTestRow('BaseItems', {
      Id: secretMovieId, ChannelId: emptyId, ParentId: secretSubfolderId, TopParentId: secretFolderId,
      Type: 'MediaBrowser.Controller.Entities.Movies.Movie', Name: 'Secret Feature', CleanName: 'secret feature', SortName: 'secret feature',
      Path: secretMoviePath, IsMovie: true, MediaType: 'Video', Genres: 'SecretGenre', PresentationUniqueKey: idKey(secretMovieId),
      Data: '{"VideoType":"VideoFile"}', DateCreated: MIN_DATE, DateModified: MIN_DATE, DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE,
    }),
    postgresTestRow('BaseItems', {
      Id: secretSeriesId, ChannelId: emptyId, ParentId: secretSubfolderId, TopParentId: secretFolderId,
      Type: 'MediaBrowser.Controller.Entities.TV.Series', Name: 'Secret Show', CleanName: 'secret show', SortName: 'secret show',
      Path: secretSubDir, IsFolder: true, IsSeries: true, MediaType: 'Video', PresentationUniqueKey: idKey(secretSeriesId),
      Data: '{}', DateCreated: MIN_DATE, DateModified: MIN_DATE, DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE,
    }),
    postgresTestRow('BaseItems', {
      Id: secretEpisodeId, ChannelId: emptyId, ParentId: secretSeriesId, TopParentId: secretFolderId,
      SeriesId: secretSeriesId, SeriesName: 'Secret Show',
      Type: 'MediaBrowser.Controller.Entities.TV.Episode', Name: 'Future Secret Episode', CleanName: 'future secret episode', SortName: 'future secret episode',
      Path: secretEpisodePath, MediaType: 'Video', PresentationUniqueKey: idKey(secretEpisodeId),
      PremiereDate: '2099-01-01 00:00:00',
      Data: '{"VideoType":"VideoFile"}', DateCreated: MIN_DATE, DateModified: MIN_DATE, DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE,
    }),
  ]);
  await database.update('BaseItems', { Id: metadataMovieId }, { ParentId: publicFolderId, TopParentId: publicFolderId });
  await database.insertBatch('AncestorIds', [
    { ItemId: publicFolderId, ParentItemId: aggregateRootId },
    { ItemId: secretFolderId, ParentItemId: aggregateRootId },
    { ItemId: metadataMovieId, ParentItemId: publicFolderId },
    { ItemId: metadataMovieId, ParentItemId: aggregateRootId },
    { ItemId: publicLibId, ParentItemId: userRootId },
    { ItemId: secretLibId, ParentItemId: userRootId },
    { ItemId: secretSubfolderId, ParentItemId: secretFolderId },
    { ItemId: secretSubfolderId, ParentItemId: aggregateRootId },
    { ItemId: secretMovieId, ParentItemId: secretSubfolderId },
    { ItemId: secretMovieId, ParentItemId: secretFolderId },
    { ItemId: secretMovieId, ParentItemId: aggregateRootId },
    { ItemId: secretSeriesId, ParentItemId: secretSubfolderId },
    { ItemId: secretSeriesId, ParentItemId: secretFolderId },
    { ItemId: secretSeriesId, ParentItemId: aggregateRootId },
    { ItemId: secretEpisodeId, ParentItemId: secretSeriesId },
    { ItemId: secretEpisodeId, ParentItemId: secretSubfolderId },
    { ItemId: secretEpisodeId, ParentItemId: secretFolderId },
    { ItemId: secretEpisodeId, ParentItemId: aggregateRootId },
  ]);
  for (const root of [userRoot, aggregateRoot]) {
    clearFolderChildIds(root);
    runtime.libraryScanHost!.invalidateChildren(root);
  }

  const alice = await runtime.users.createUser({ Name: 'Alice', Password: 'alice-password' });
  const bob = await runtime.users.createUser({ Name: 'Bob', Password: 'bob-password' });
  await runtime.users.updatePolicy(alice.Id, {
    ...alice.Policy,
    EnableAllFolders: false,
    EnabledFolders: [idKey(publicLibId)],
    EnableLiveTvAccess: true,
    EnableLiveTvManagement: true,
    EnableUserPreferenceAccess: true,
  });
  await runtime.users.updatePolicy(bob.Id, {
    ...bob.Policy,
    EnableAllFolders: true,
    EnableUserPreferenceAccess: true,
  });

  const sharedDevice = { Client: 'LivingRoom', Device: 'TV', DeviceId: 'shared-living-room-tv', Version: '1' };
  const aliceLogin = await runtime.authentication.login({ Username: 'Alice', Pw: 'alice-password' }, sharedDevice, { remoteEndPoint: '127.0.0.1' });
  const bobLogin = await runtime.authentication.login({ Username: 'Bob', Pw: 'bob-password' }, sharedDevice, { remoteEndPoint: '127.0.0.1' });
  const aliceRequest = metadataHttpRequest(baseUrl, aliceLogin.AccessToken, t.signal);
  const bobRequest = metadataHttpRequest(baseUrl, bobLogin.AccessToken, t.signal);

  // SEC-3: Alice sees Public Movies, never Secret Library items via single item, subfolder filters, upcoming, recommendations, or counts.
  assert.equal((await aliceRequest(`/Users/${idKey(alice.Id)}/Items/${idKey(metadataMovieId)}`)).status, 200);
  assert.equal((await aliceRequest(`/Users/${idKey(alice.Id)}/Items/${idKey(secretMovieId)}`)).status, 404);
  // Neither playback negotiation nor a range probe should distinguish an
  // inaccessible movie from an item that never existed.
  for (const id of [idKey(secretMovieId), 'd36afd817f1b4d2e82b113aa5a058e2a']) {
    for (const [endpoint, method] of [['PlaybackInfo', 'GET'], ['PlaybackInfo', 'POST'], ['File', 'GET'], ['File', 'HEAD']]) {
      const denied = await aliceRequest('/Items/' + id + '/' + endpoint, { method,
        ...(endpoint === 'File' && { headers: { Range: 'bytes=0-7' } }),
        ...(method === 'POST' && { body: { UserId: idKey(alice.Id) } }),
      });
      assert.equal(denied.status, 404);
      for (const header of ['content-range', 'accept-ranges', 'etag', 'last-modified', 'location']) {
        assert.equal(denied.headers.has(header), false);
      }
      if (method === 'HEAD') assert.equal(denied.bytes.length, 0);
      else {
        assert.equal(denied.body?.status, 404);
        assert.equal(denied.body.title, 'Not Found');
        assert.ok(!denied.bytes.toString().includes(id));
      }
    }
  }
  const aliceFilters = await aliceRequest(`/Items/Filters?userId=${idKey(alice.Id)}&parentId=${idKey(secretSubfolderId)}`);
  assert.equal(aliceFilters.status, 200);
  assert.deepEqual(aliceFilters.body.Genres ?? [], []);
  const aliceUpcoming = await aliceRequest(`/Shows/Upcoming?userId=${idKey(alice.Id)}&parentId=${idKey(secretSeriesId)}`);
  assert.equal(aliceUpcoming.status, 200);
  assert.deepEqual(aliceUpcoming.body.Items, []);
  const aliceRecs = await aliceRequest(`/Movies/Recommendations?userId=${idKey(alice.Id)}&parentId=${idKey(secretSubfolderId)}`);
  assert.equal(aliceRecs.status, 200);
  assert.deepEqual(aliceRecs.body, []);
  const aliceCounts = await aliceRequest(`/Items/Counts?userId=${idKey(alice.Id)}`);
  assert.equal(aliceCounts.status, 200);
  assert.equal(aliceCounts.body.MovieCount, 1);

  // Bob (EnableAllFolders: true) sees both movies.
  assert.equal((await bobRequest(`/Users/${idKey(bob.Id)}/Items/${idKey(secretMovieId)}`)).status, 200);
  const bobCounts = await bobRequest(`/Items/Counts?userId=${idKey(bob.Id)}`);
  assert.equal(bobCounts.status, 200);
  assert.equal(bobCounts.body.MovieCount, 2);

  // SEC-2: Alice (LiveTvManagement) cannot delete a structural library folder or regular movie via DELETE /LiveTv/Recordings/{id}.
  assert.equal((await aliceRequest(`/LiveTv/Recordings/${idKey(publicLibId)}`, { method: 'DELETE' })).status, 404);
  assert.equal((await aliceRequest(`/LiveTv/Recordings/${idKey(metadataMovieId)}`, { method: 'DELETE' })).status, 404);
  assert.equal((await database.rows('BaseItems', { where: { Id: publicLibId } })).length, 1);
  assert.equal((await database.rows('BaseItems', { where: { Id: metadataMovieId } })).length, 1);

  // SEC-4: Alice cannot change Bob's password (403); admin can inspect both users.
  assert.equal((await aliceRequest(`/Users/${idKey(bob.Id)}/Password`, {
    method: 'POST',
    body: { CurrentPw: 'bob-password', NewPw: 'hijacked' },
  })).status, 403);
  assert.equal((await bobRequest('/Users/Me')).status, 200);

  // SEC-5: Both Alice and Bob have active sessions on shared-living-room-tv.
  // When Alice logs out, Bob's session and token on the same DeviceId must remain active.
  await runtime.sessions.logActivity(
    { IsAuthenticated: true, IsApiKey: false, IsAdministrator: false, UserId: alice.Id, User: await runtime.users.getUser(alice.Id), Token: aliceLogin.AccessToken, ...sharedDevice } as never,
    { remoteEndPoint: '127.0.0.1' },
  );
  await runtime.sessions.logActivity(
    { IsAuthenticated: true, IsApiKey: false, IsAdministrator: false, UserId: bob.Id, User: await runtime.users.getUser(bob.Id), Token: bobLogin.AccessToken, ...sharedDevice } as never,
    { remoteEndPoint: '127.0.0.1' },
  );
  assert.equal((await aliceRequest('/Sessions/Logout', { method: 'POST' })).status, 204);
  assert.equal((await aliceRequest('/Users/Me')).status, 401);
  assert.equal((await bobRequest('/Users/Me')).status, 200);
  const sessionsAfterLogout = (await adminRequest('/Sessions')).body as Array<{ UserId: string; DeviceId: string }>;
  assert.equal(sessionsAfterLogout.some(s => idKey(s.UserId) === idKey(bob.Id) && s.DeviceId === sharedDevice.DeviceId), true);
  assert.equal(sessionsAfterLogout.some(s => idKey(s.UserId) === idKey(alice.Id) && s.DeviceId === sharedDevice.DeviceId), false);
});
