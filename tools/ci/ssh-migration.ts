import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { exists } from '../../src/migration/emby/files.js';
import { inventoryDigest, member } from '../database/instance-channel.ts';
import type { HandoffDeployment } from '../../tests/migration/native-handoff.ts';

type Installation = Parameters<NonNullable<HandoffDeployment['delivery']>>[0];
const mount = (source: string, writable = false) => ['--mount', 'type=bind,source=' + source + ',target=' + source +
  (writable ? '' : ',readonly')];
const command = (program: string, args: string[], env = process.env) => execFileSync(program, args, {
  encoding: 'utf8', env, timeout: 90000, stdio: ['ignore', 'pipe', 'pipe'],
});

// Two independent processes with disjoint volumes talk to the real SSH
// service on loopback. Neither the service nor the key survives the test.
export async function deliverInstallation(t: TestContext, image: string, sendInDocker: boolean, receiveInDocker: boolean,
  { instance, artwork, movies, work, schema, serverId }: Installation) {
  const directory = await realpath(await mkdtemp(path.join(homedir(), '.mm-transfer-')));
  const sender = path.join(directory, 'sender'), receiver = path.join(directory, 'receiver');
  const parent = path.join(work, 'destination'), output = path.join(parent, 'bundle');
  const cli = path.resolve('tools/database/stream-jellyfin.ts');
  const user = receiveInDocker ? 'mmtransfer' : userInfo().username;
  for (const name of [directory, output, cli, process.execPath, serverId, user]) assert.match(name, /^[a-zA-Z0-9_./-]+$/u);
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const dir of [sender, receiver, parent]) await mkdir(dir, { mode: 0o700 });
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const address = socket.address();
  assert.ok(address && typeof address === 'object');
  const port = String(address.port);
  socket.close();
  await once(socket, 'close');
  for (const dir of [sender, receiver])
    command('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path.join(dir, 'key')]);
  const key = (dir: string) => readFile(path.join(dir, 'key.pub'), 'utf8');
  const write = (filename: string, contents: string) => writeFile(filename, contents, { mode: 0o600 });
  await write(path.join(receiver, 'authorized_keys'), 'restrict ' + await key(sender));
  await write(path.join(sender, 'known_hosts'), 'instance-transfer ' + await key(receiver));
  const libraries = path.join(receiver, 'libraries.json');
  const forced = [process.execPath, cli, 'instance-receiver', '--expect-server-id', serverId,
    '--output', output, '--libraries', libraries].join(' ');
  const clientConfig = path.join(sender, 'config'), daemonConfig = path.join(receiver, 'config');
  await write(clientConfig, ['Host instance-transfer', 'HostName 127.0.0.1', 'Port ' + port, 'User ' + user,
    'IdentityFile ' + path.join(sender, 'key'), 'IdentitiesOnly yes', 'HostKeyAlias instance-transfer',
    'UserKnownHostsFile ' + path.join(sender, 'known_hosts'), 'RemoteCommand ' + forced, ''].join('\n'));
  await write(daemonConfig, ['ListenAddress 127.0.0.1', 'Port ' + port, 'PidFile none', 'HostKey ' + path.join(receiver, 'key'),
    'AllowUsers ' + user, 'UsePAM no', 'AuthenticationMethods publickey', 'PasswordAuthentication no', 'PermitRootLogin no',
    'PermitTTY no', 'PermitUserRC no', 'DisableForwarding yes', 'StrictModes yes', 'AuthorizedKeysFile ' + path.join(receiver, 'authorized_keys'),
    'ForceCommand ' + forced, ''].join('\n'));
  const base = ['run', '--init', '--rm', '--network=host', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--user', process.getuid!() + ':' + process.getgid!(), '--tmpfs', '/tmp:rw,nosuid,nodev',
    ...mount(process.execPath), ...['src', 'tools', 'plugins', 'packages', 'node_modules', 'package.json'].flatMap(file => mount(path.resolve(file)))];
  const environment = { ...process.env, MEDIAMANAGER_POSTGRES: process.env.MEDIAMANAGER_TEST_POSTGRES };
  const send = (...flags: string[]) => {
    const args = [process.execPath, cli, 'instance-send', '--expect-server-id', serverId, '--instance', instance,
      '--schema', schema, '--postgres-url-env', 'MEDIAMANAGER_POSTGRES', '--receiver', 'instance-transfer',
      '--ssh-config', clientConfig, ...flags];
    return JSON.parse(sendInDocker ? command('docker', [...base, ...mount(instance), ...mount(artwork), ...mount(sender),
      '--env', 'MEDIAMANAGER_POSTGRES', image, ...args], environment) : command(process.execPath, args.slice(1), environment));
  };
  const refused = () => {
    assert.throws(() => send(), (error: Error & { stderr?: string }) => !!error.stderr?.includes('SSH receiver'));
  };
  refused();
  const withReceiver = async <T>(volume: string[], run: (name: string) => Promise<T>) => {
    const name = 'receiver-' + randomUUID();
    const sshd = ['/usr/sbin/sshd', '-D', '-e', '-f', daemonConfig];
    const processArgs = receiveInDocker ? ['docker', ...base, '--name', name, ...mount(receiver),
      ...mount(movies), ...volume, image, ...sshd] : sshd;
    const daemon = spawn(processArgs[0], processArgs.slice(1), { stdio: ['ignore', 'ignore', 'pipe'] });
    const finished = once(daemon, 'close');
    const ready = Promise.withResolvers<void>();
    const timer = setTimeout(() => ready.reject(new Error('SSH receiver did not start')), 20000);
    let log = '';
    daemon.stderr.setEncoding('utf8');
    daemon.stderr.on('data', data => {
      log = (log + data).slice(-4096);
      if (log.includes('Server listening on 127.0.0.1 port ' + port)) ready.resolve();
    });
    daemon.once('close', () => ready.reject(new Error('SSH receiver stopped before listening')));
    try {
      await ready.promise;
      return await run(name);
    } catch (error) {
      t.diagnostic(log.replaceAll(directory, '<fixture>'));
      throw error;
    } finally {
      clearTimeout(timer);
      if (daemon.exitCode === null && daemon.signalCode === null) {
        if (receiveInDocker) command('docker', ['stop', '--time', '10', name]);
        else daemon.kill();
      }
      await finished;
    }
  };

  const approval = (destination: string) => ['--stopped', 'confirmed', '--private', 'confirmed',
    '--output', output, '--destination', destination];
  if (receiveInDocker) {
    // Limit only the disposable receiver. The real sender must distinguish
    // this refusal from a bad mount, a lost session or an identity mismatch.
    const limited = parent + ':rw,nosuid,nodev,size=16384,mode=0700,uid=' + process.getuid!() + ',gid=' + process.getgid!();
    await withReceiver(['--tmpfs', limited], async name => {
      await write(libraries, JSON.stringify([{ root: movies }]));
      const preview = send();
      assert.equal(preview.review, true);
      assert.ok(BigInt(preview.availableBytes) > 0n && BigInt(preview.availableBytes) <= 16384n);
      // On tmpfs each nonempty file consumes a separate page. Offer a
      // smaller logical payload than the available space over the same SSH
      // channel. The receiver must refuse it before asking for any content.
      const digest = createHash('sha256').update('x').digest('hex');
      const entries = ['config', 'log', 'cache', 'data', 'data/data', 'data/metadata'].map(name =>
        member({ name, sha256: null, mode: 0o700, mtimeUs: '0', bytes: 0 }));
      for (let i = 0; i < 8; i++) entries.push(member({ name: 'cache/' + i, sha256: digest,
        mode: 0o600, mtimeUs: '0', bytes: 1 }));
      const header = { destination: preview.destination, serverId, databaseBytes: 1, streamSha256: digest, count: entries.length };
      const generation = inventoryDigest(header, entries);
      assert.ok(BigInt(preview.availableBytes) > 9n);
      const refusedOffer = spawnSync('ssh', ['-F', clientConfig, '-a', '-x', '-T', '-o', 'BatchMode=yes',
        '-o', 'StrictHostKeyChecking=yes', 'instance-transfer'], { encoding: 'utf8', timeout: 30000,
        input: [{ ...header, generation }, ...entries].map(record => JSON.stringify(record) + '\n').join('') });
      assert.ifError(refusedOffer.error);
      assert.notEqual(refusedOffer.status, 0);
      const [hello, refusal] = refusedOffer.stdout.trim().split('\n').map(record => JSON.parse(record));
      assert.equal(hello.destination, preview.destination);
      assert.deepEqual(refusal, { generation, problem: 'space' });
      command('docker', ['exec', name, 'test', '!', '-e', output]);
      t.diagnostic('A 9-byte offer with eight distinct files was refused before creating the destination on 16 KiB tmpfs.');
      assert.throws(() => send(...approval(preview.destination)), (error: Error & { stderr?: string }) =>
        !!error.stderr?.includes('Insufficient receiver space for the remaining transfer.'));
      command('docker', ['exec', name, 'test', '!', '-e', output]);
      t.diagnostic('SSH refused the transfer on a 16 KiB receiver volume before creating the destination.');
    });
  }
  return withReceiver(mount(parent, true), async () => {
    await write(libraries, JSON.stringify([{ root: movies + '-missing' }]));
    refused();
    await write(libraries, JSON.stringify([{ root: movies }]));
    await chmod(parent, 0o500);
    try { refused(); } finally { await chmod(parent, 0o700); }
    const review = send();
    assert.equal(review.review, true);
    assert.equal(review.output, output);
    assert.equal(await exists(output), false);
    const flags = approval(review.destination);
    const receipt = send(...flags);
    assert.equal(receipt.verified, true);
    assert.equal(receipt.serverId, serverId);
    assert.ok(receipt.sent > 0);
    assert.match(receipt.generation, /^[a-f0-9]{64}$/u);
    const retry = send(...flags);
    assert.equal(retry.generation, receipt.generation);
    assert.equal(retry.sent, 0);
    assert.equal(retry.reused, receipt.sent);
    t.diagnostic('SSH delivered and reverified ' + receipt.sent + ' files. SHA-256 ' + receipt.generation);
    return path.join(output, 'instance');
  });
}
