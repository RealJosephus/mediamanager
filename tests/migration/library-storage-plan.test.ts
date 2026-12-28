import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { linuxRcloneMounts, mediaFoldersUnchanged, planLocalMedia, rcloneMountPoints } from '../../src/migration/library-storage-plan.js';
import { libraryReturnPaths } from '../../src/storage-bootstrap.js';
import { planStorage } from '../../tools/database/plan-storage.ts';
import { openStorageFixture } from '../storage/configured-fixture.ts';

test('rclone detection retains mount points without publishing remote names or command lines', () => {
  assert.deepEqual(linuxRcloneMounts([
    '68 24 0:49 / /mnt/Drive\\040A rw - fuse.rclone private:folder rw',
    '69 24 0:50 / /mnt/DriveB rw - fuse.sshfs other:folder rw',
  ].join('\n')), ['/mnt/Drive A']);
  assert.throws(() => rcloneMountPoints({ mountPoints: [{ Fs: 'private:' }] }));
});

test('storage review handles missing drives, empty mount points, rclone and real read-only access', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'storage plan-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = path.join(root, 'server'), library = path.join(data, 'root', 'default', 'Movies');
  const media = path.join(root, 'Drive A'), missing = path.join(root, 'Old mount');
  const output = path.join(root, 'storage.json'), paths = path.join(root, 'paths.json'), rc = path.join(root, 'rclone.json');
  await mkdir(library, { recursive: true });
  await mkdir(media);
  await writeFile(path.join(library, 'original.mblink'), missing);
  await writeFile(path.join(library, 'options.xml'), '<LibraryOptions><PathInfos><MediaPathInfo><Path>'
    + missing.replaceAll('&', '&amp;') + '</Path></MediaPathInfo></PathInfos></LibraryOptions>');
  await writeFile(rc, JSON.stringify({ mountPoints: [{ MountPoint: media, Fs: 'do-not-emit:' }] }));
  const args = ['--jellyfin-data', data, '--rclone-mounts', rc, '--output', output];
  const first = await planStorage(args);
  assert.equal(first.ready, false);
  assert.equal(first.folders.length, 1);
  assert.equal(first.folders[0].status, 'missing');
  assert.ok(!JSON.stringify(first).includes('do-not-emit'));
  await assert.rejects(access(output), { code: 'ENOENT' });
  await mkdir(missing);
  const empty = await planStorage(args);
  assert.equal(empty.folders[0].status, 'empty');
  assert.equal(empty.output, null);
  assert.equal(await mediaFoldersUnchanged(empty.folders), true);
  await writeFile(path.join(media, 'clip.mkv'), 'movie content');
  await writeFile(paths, JSON.stringify({ [missing]: media }));
  const mapped = [...args, '--paths', paths];
  const plan = await planStorage(mapped);
  assert.equal(plan.ready, true);
  assert.equal(plan.folders[0].identityRoot, missing);
  assert.equal(plan.folders[0].rcloneMount, media);
  assert.equal(plan.folders[0].returnAction, 'restore-original-path');
  assert.equal(plan.output, output);
  const before = await readFile(output, 'utf8');
  // An old mount can be readable again yet contain unrelated files. Follow
  // the actual active mapping, even if the original path looks healthy.
  await writeFile(path.join(missing, 'unrelated.mkv'), 'unrelated');
  assert.equal(await mediaFoldersUnchanged(empty.folders), false);
  const occupied = await planStorage(['--jellyfin-data', data]);
  assert.equal(await mediaFoldersUnchanged(occupied.folders), true);
  await rename(missing, path.join(root, 'disconnected'));
  await mkdir(missing);
  await writeFile(path.join(missing, 'unrelated.mkv'), 'unrelated');
  assert.equal(await mediaFoldersUnchanged(occupied.folders), false);
  const settings = JSON.parse(before);
  const contract = { mounts: [] };
  const configured = libraryReturnPaths(settings, contract);
  const back = await planLocalMedia(data, contract, new Map(), [media], configured);
  assert.equal(back.folders[0].original, 'readable');
  assert.equal(back.folders[0].root, media);
  assert.equal(back.folders[0].returnAction, 'restore-original-path');
  assert.equal(back.folders[0].rcloneMount, media);
  assert.equal(configured(path.join(missing, 'film')), path.join(media, 'film'));
  assert.equal(configured(path.join(root, 'Elsewhere')), undefined);
  const nested = structuredClone(settings);
  nested.mounts[0].root = '/subset';
  assert.equal(libraryReturnPaths(nested, contract)(missing), path.join(media, 'subset'));
  nested.mounts.push({ ...nested.mounts[0], path: nested.mounts[0].path + '/extras' });
  assert.equal(libraryReturnPaths(nested, contract)(missing), null);
  const remote = structuredClone(settings);
  remote.instances[0] = { id: settings.instances[0].id, type: 'third-party-provider',
    config: { root: media, url: 'https://do-not-emit.invalid' }, credentials: { secret: 'do-not-emit' } };
  const virtual = await planLocalMedia(data, contract, new Map(), [], libraryReturnPaths(remote, contract));
  assert.equal(virtual.folders[0].status, 'virtual');
  assert.equal(virtual.folders[0].returnAction, 'restore-original-path');
  assert.equal(virtual.ready, false);
  assert.doesNotMatch(JSON.stringify(virtual), /do-not-emit|third-party-provider/);
  await assert.rejects(planStorage(mapped), { code: 'EEXIST' });
  assert.equal(await readFile(output, 'utf8'), before);
  const storage = await openStorageFixture(t, output, { portableMountContract: { mounts: [] } });
  assert.equal(String(await storage.mediaFileSystem.readFile(path.join(missing, 'clip.mkv'))), 'movie content');
  assert.deepEqual(storage.management().mounts.find(row => row.identityRoot === missing)?.writes, []);
  await writeFile(path.join(library, 'remote.mblink'), 'https://account:do-not-emit@example.net/');
  const unsafe = await planStorage(['--jellyfin-data', data]);
  assert.equal(unsafe.ready, false);
  assert.equal(unsafe.unsupported, 1);
  assert.ok(!JSON.stringify(unsafe).includes('do-not-emit'));
  const portable = await planLocalMedia(data, { mounts: [{ mountId: 'original', identityRoot: '/inside/the/container',
    pathStyle: 'posix', caseSensitive: true, accessRoot: '/existing/virtual-root', returnPolicy: 'required' }] },
    new Map([['/inside/the/container', media]]));
  assert.equal(portable.ready, true);
  assert.equal(portable.definition.mounts[0].path, '/existing/virtual-root');
  assert.equal(portable.definition.instances[0].config.root, media);
  assert.equal(portable.definition.instances[0].config.writable, false);
});
