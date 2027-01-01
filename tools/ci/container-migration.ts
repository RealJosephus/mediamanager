import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeHandoff, type HandoffDeployment } from '../../tests/migration/native-handoff.ts';
import { resolveNativeTools } from '../compat/native-process-inputs.ts';
import { deliverInstallation } from './ssh-migration.ts';

// Keep the designated Jellyfin build, isolated .NET installation and media
// executables identical to the native test. The image provides only system
// libraries. Each container sees just its own instance and approved volumes.
const image = process.env.MEDIAMANAGER_CONTAINER_RUNTIME;
assert.ok(image && /^sha256:[a-f0-9]{64}$/u.test(image));
const runtime = image;
const { dotnet, ffmpeg } = await resolveNativeTools();
const dll = path.resolve(process.env.MEDIAMANAGER_JELLYFIN_DLL!);
const read = (file: string, target = file) => ['--mount', 'type=bind,source=' + file + ',target=' + target + ',readonly'];
const server = () => [...['package.json', 'node_modules', 'src', 'packages', 'plugins', 'tools']
  .flatMap(file => read(path.resolve(file), '/server/' + file)), ...read(process.execPath, '/usr/local/bin/node')];
const write = (file: string) => ['--mount', 'type=bind,source=' + file + ',target=' + file];
const docker = (...args: string[]) => execFileSync('docker', args, { timeout: 60000, encoding: 'utf8' }).trim();
const present = (name: string) => docker('ps', '-aq', '--filter', 'name=^/' + name + '$');
async function removed(name: string) {
  const deadline = Date.now() + 15000;
  while (present(name)) {
    if (Date.now() >= deadline) assert.fail('Previous writer has not been removed: ' + name);
    await delay(200);
  }
}

test('a full migration volume after approval preserves both the stopped source and the selected server', () => {
  const uid = process.getuid!(), gid = process.getgid!();
  docker('run', '--rm', '--network=none', '--read-only', '--user', uid + ':' + gid, '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--tmpfs', '/tmp:rw,nosuid,nodev', '--env', 'HOME=/tmp',
    '--tmpfs', '/limited:rw,nosuid,nodev,size=8388608,mode=0700,uid=' + uid + ',gid=' + gid,
    '--tmpfs', '/receipt:rw,nosuid,nodev,size=65536,mode=0700,uid=' + uid + ',gid=' + gid,
    '--workdir', '/server', ...server(), runtime, '/usr/local/bin/node', 'tools/ci/full-migration.ts');
});

for (const [jellyfin, manager] of [['native', 'native'], ['docker', 'native'], ['native', 'docker'], ['docker', 'docker']]) {
  test('Jellyfin ' + jellyfin + ' and MediaManager ' + manager + ' exchange the latest catalog and one artwork volume',
    { timeout: 300000 }, async t => {
      const containers: string[] = [];
      t.after(async () => {
        for (const name of containers) {
          if (docker('ps', '-q', '--filter', 'name=^/' + name + '$')) docker('stop', '--time', '30', name);
          await removed(name);
        }
      });
      function start(root: string, mounts: string[], variables: NodeJS.ProcessEnv, command: string[]) {
        for (const prior of containers) assert.equal(present(prior), '', 'Previous writer has not been removed');
        const name = 'handoff-' + randomUUID();
        containers.push(name);
        const child = spawn('docker', ['run', '--name', name, '--init', '--rm', '--network=host', '--read-only',
          '--user', process.getuid!() + ':' + process.getgid!(), '--cap-drop=ALL', '--security-opt=no-new-privileges',
          '--tmpfs', '/tmp:rw,nosuid,nodev', '--workdir', root, '--env', 'HOME=/tmp', ...read(path.dirname(ffmpeg)),
          ...mounts, ...Object.keys(variables).flatMap(key => ['--env', key]), runtime, ...command],
        { env: { ...process.env, ...variables }, stdio: ['ignore', 'pipe', 'pipe'] });
        return { child, name };
      }
      const deployment: HandoffDeployment = {
        // Keep both same-device and split-device handoffs in the matrix.
        separateArtwork: jellyfin === manager,
        delivery: source => deliverInstallation(t, runtime, manager === 'docker', jellyfin === 'docker', source),
        afterReferenceStop: jellyfin === 'docker' ? () => removed(containers.at(-1)!) : undefined,
      };
      if (jellyfin === 'docker') deployment.reference = ({ movies, artwork }) => input => {
        assert.equal(input.dotnet, dotnet);
        assert.equal(input.args[0], dll);
        const mounts = [...read(path.dirname(dll)), ...read(path.dirname(dotnet)), ...write(input.root), ...read(movies)];
        if (!artwork.startsWith(input.root + path.sep)) mounts.push(...write(artwork));
        return start(input.root, mounts, { ...input.runtimeEnvironment, DOTNET_ROOT: path.dirname(dotnet) },
          [dotnet, ...input.args]).child;
      };
      if (manager === 'docker') deployment.manager = async ({ movies, artwork }, env, port) => {
        const { MEDIAMANAGER_INSTANCE, MEDIAMANAGER_STORAGE, MEDIAMANAGER_POSTGRES, MEDIAMANAGER_POSTGRES_SCHEMA } = env;
        assert.ok(MEDIAMANAGER_INSTANCE && MEDIAMANAGER_STORAGE && MEDIAMANAGER_POSTGRES && MEDIAMANAGER_POSTGRES_SCHEMA);
        // The local storage plugin publishes default application mounts by
        // atomically replacing the configuration beside the imported instance.
        // Mount only that installation bundle, never the parent workspace.
        const bundle = path.dirname(MEDIAMANAGER_INSTANCE);
        assert.equal(path.basename(MEDIAMANAGER_INSTANCE), 'instance');
        assert.equal(MEDIAMANAGER_STORAGE, MEDIAMANAGER_INSTANCE + '.storage.json');
        assert.ok(['Manager', 'Reinstalled', 'Received'].includes(path.basename(bundle)));
        const { name, child } = start('/server', [
          ...server(),
          ...write(bundle), ...write(artwork), ...read(movies),
        ], { MEDIAMANAGER_INSTANCE, MEDIAMANAGER_STORAGE, MEDIAMANAGER_POSTGRES, MEDIAMANAGER_POSTGRES_SCHEMA,
          JELLYFIN_FFMPEG: ffmpeg, MEDIAMANAGER_FFMPEG: ffmpeg, MEDIAMANAGER_FFPROBE: process.env.MEDIAMANAGER_FFPROBE },
        ['/usr/local/bin/node', 'src/main.js']);
        const finished = once(child, 'close');
        child.stdout.resume();
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (text: string) => {
          const errors = text.match(/\b(?:[A-Za-z]+Error|E[A-Z_]{3,})\b/gu);
          if (errors) t.diagnostic(errors.join(', '));
        });
        for (let attempt = 0; attempt < 120; attempt++) {
          assert.equal(child.exitCode, null, 'The managed server exited during startup');
          const response = await fetch('http://127.0.0.1:' + port + '/System/Info/Public',
            { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
          if (response?.ok) {
            await response.body?.cancel();
            const mounts: { Source: string; Destination: string; RW: boolean }[] =
              JSON.parse(docker('inspect', '--format', '{{json .Mounts}}', name));
            for (const root of [bundle, artwork, movies]) {
              const mount = mounts.find(entry => entry.Destination === root);
              assert.equal(mount?.Source, root);
              assert.equal(mount.RW, root !== movies);
            }
            const storage = JSON.parse(await readFile(MEDIAMANAGER_STORAGE, 'utf8'));
            assert.ok(storage.prefixes.some((entry: { purpose?: string }) => entry.purpose === 'application'));
            return { async close() {
              docker('stop', '--time', '30', name);
              assert.deepEqual(await finished, [0, null], 'MediaManager must stop cleanly before conversion');
              await removed(name);
            } };
          }
          await delay(250);
        }
        throw new Error('The managed container did not become ready');
      };
      await nativeHandoff(t, deployment);
      assert.equal(containers.length, (jellyfin === 'docker' ? 4 : 0) + (manager === 'docker' ? 3 : 0));
      for (const name of containers) assert.equal(present(name), '');
      t.diagnostic('Removed ' + containers.length + ' containers using ' + runtime);
    });
}
