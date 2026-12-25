import assert from 'node:assert/strict';
import test from 'node:test';
import { setupItemLibrary } from './library-media-fixture.ts';

export const requiredValidationServices = ['postgres'];

test('Emby directory selection and write validation stay in the authorized VFS namespace', async t => {
  const { adapter, origin, login, readerLogin, instanceRoot } = await setupItemLibrary(t);
  const root = 'Z:\\EditMedia';
  await adapter.mkdir!('/Film #1');
  await adapter.mkdir!('/Album');
  const post = (action: string, fields: Record<string, string | boolean>, form = false, token = login.AccessToken, emby = true) => {
    const body = form ? new URLSearchParams(Object.entries(fields).map(([key, value]) => [key, String(value)])) : JSON.stringify(fields);
    return fetch(origin + (emby ? '/emby' : '') + '/Environment/' + action, { method: 'POST', signal: t.signal, body, headers: {
      Authorization: 'MediaBrowser Client="' + (emby ? 'Emby Web' : 'Jellyfin Web') +
        '", Device="Test", DeviceId="item-edit-device", Version="1", Token="' + token + '"',
      'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
    } });
  };
  const directories = { path: root, includeFiles: false, includeDirectories: true };
  const browse = (path: string) => fetch(origin + '/Environment/' + path,
    { signal: t.signal, headers: { Authorization: 'MediaBrowser Token="' + login.AccessToken + '"' } });
  assert.deepEqual(await (await browse('Drives')).json(), [{ Name: root, Path: root, Type: 'Directory' }]);
  assert.equal((await browse('ParentPath?path=' + encodeURIComponent(root))).status, 204);
  assert.equal((await post('DirectoryContents', { ...directories, path: instanceRoot })).status, 404);
  assert.equal((await post('ValidatePath', { Path: instanceRoot })).status, 404);
  const entries = (names: string[], Type: string) => names.map(Name => ({ Name, Path: root + '\\' + Name, Type }));
  const folders = entries(['Album', 'Film #1'], 'Directory');
  const files = entries(['hidden.mkv', 'movie.mkv'], 'File');
  assert.deepEqual(await (await post('DirectoryContents', { Path: root })).json(), []);
  const file = root + '\\movie.mkv';
  assert.equal((await post('ValidatePath', { Path: file })).status, 204);
  assert.equal((await post('ValidatePath', { Path: file, IsFile: false })).status, 404);
  assert.equal((await post('ValidatePath', { Path: file, IsFile: true })).status, 204);
  assert.equal((await post('ValidatePath', { Path: file, ValidateWriteable: true })).status, 404);
  assert.equal((await post('ValidatePath', { Path: file, ValidateWritable: true })).status, 204);
  for (const form of [false, true]) {
    const result = await post('DirectoryContents', directories, form);
    assert.equal(result.status, 200, form ? 'Form directory query' : 'JSON directory query');
    assert.deepEqual(await result.json(), folders);
    assert.deepEqual(await (await post('DirectoryContents', { Path: root, IncludeFiles: true }, form)).json(), files);
    assert.deepEqual(await (await post('DirectoryContents', { ...directories, path: root + '\\Album' }, form)).json(), []);
    assert.equal((await post('ValidatePath', { Path: root + '\\Film #1', ValidateWriteable: true }, form)).status, 204);
    assert.equal((await post('ValidatePath', { Path: root + '\\Missing' }, form)).status, 404);
    assert.equal((await post('DirectoryContents', directories, form, readerLogin.AccessToken)).status, 403);
    assert.equal((await post('ValidatePath', { Path: root, ValidateWriteable: true }, form, readerLogin.AccessToken)).status, 403);
  }
  assert.equal((await post('DirectoryContents', directories, false, login.AccessToken, false)).status, 404);
  assert.equal((await post('DirectoryContents', { ...directories, path: '' })).status, 400);
  assert.equal((await post('DirectoryContents', { ...directories, includeFiles: 'maybe' })).status, 400);
  const after = await post('DirectoryContents', { ...directories, includeFiles: true, path: root + '\\Film #1' });
  assert.deepEqual(await after.json(), []);
  const jellyfin = await browse('DirectoryContents?' + new URLSearchParams({ path: root, includeDirectories: 'true' }));
  assert.deepEqual(await jellyfin.json(), folders);
});
