import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { nativeModel } from '../../src/database/model.js';
import { sendJellyfinDatabase } from '../../src/migration/jellyfin-stream.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import { pathApi } from '../../src/migration/mounted-asset.js';
import { databaseCliExitCodes } from './cli-common.ts';
import { digestPattern, Input, instanceFormat, InstanceTransferError, type InstanceGreeting } from './instance-channel.ts';
import { reviewInstanceSource, sendInstance } from './instance-sender.ts';

export type Receiver = { alias: string; output: string; destination: string; availableBytes: string; serverId: string };
type Delivery = { output: string; destination: string; database: PostgresDatabase };
export class ReceiverError extends Error {
  constructor() { super('Check the configured SSH receiver, destination, server identity and connection.'); }
}

// EPIPE or EOF can precede the SSH exit status. Only accept that status
// after a matching greeting and delivery approval. Keep stderr private.
function deliveryStatus(child: ChildProcessWithoutNullStreams, closed: Promise<unknown>, fail: () => void) {
  let approved = false;
  let timer: NodeJS.Timeout | undefined;
  const finish = () => {
    if (!approved) return fail();
    timer ??= setTimeout(fail, 3000);
  };
  child.stdin.on('error', finish);
  child.once('close', () => clearTimeout(timer));
  return {
    approve() { approved = true; },
    async check() {
      if (!approved) return;
      if (child.exitCode === null && child.signalCode === null &&
          (child.stdin.destroyed || child.stdin.errored || child.stdout.readableEnded)) {
        finish();
        await closed;
      }
      if (child.exitCode === databaseCliExitCodes.receiverSpace) throw new InstanceTransferError('receiver-space');
    },
  };
}

export function receiverName(name?: string) {
  return name && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(name) ? name : undefined;
}

// Only the service operator can select the SSH configuration, identity,
// known hosts and fixed RemoteCommand. No shell or client-supplied arguments.
function openReceiver(alias: string, config?: string) {
  if (!receiverName(alias) || config !== undefined && (!path.isAbsolute(config) || /[\r\n\0]/.test(config) ||
    path.resolve(config).startsWith('\\\\'))) throw new ReceiverError();
  const env: NodeJS.ProcessEnv = {};
  for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'HOME', 'TEMP', 'TMP', 'LANG'])
    if (process.env[name]) env[name] = process.env[name];
  return spawn('ssh', [...config ? ['-F', config] : [], '-a', '-x', '-T', '-o', 'BatchMode=yes', '-o', 'ClearAllForwardings=yes',
    '-o', 'PermitLocalCommand=no', '-o', 'StrictHostKeyChecking=yes', '-o', 'ControlPath=none',
    '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', alias],
  { env, windowsHide: true, shell: false });
}

export function connectReceiver(alias: string, serverId: string, config?: string, delivery?: Delivery) {
  return exchangeWithReceiver(openReceiver(alias, config), alias, serverId, delivery);
}

function announcement(hello: Record<string, unknown>, serverId: string): InstanceGreeting {
  const { receiver, programData, destination, output, availableBytes, libraries, partial } = hello;
  if (receiver !== instanceFormat || hello.serverId !== serverId || typeof output !== 'string' ||
    !output || output.length > 2048 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(output) ||
    !pathApi(output).isAbsolute(output) || typeof programData !== 'string' || programData !== pathApi(output).join(output, 'instance', 'data') ||
    typeof destination !== 'string' || !digestPattern.test(destination) ||
    typeof availableBytes !== 'string' || !/^(?:0|[1-9]\d{0,30})$/u.test(availableBytes) ||
    !Array.isArray(libraries) || libraries.some(value => typeof value !== 'string') ||
    partial !== undefined && (typeof partial !== 'string' || !digestPattern.test(partial))) throw new ReceiverError();
  return { receiver, serverId, programData, destination, output, availableBytes, libraries, partial };
}

// Use a separate protocol and SSH alias for private files and plugin code.
// The receiver chooses all target paths. Review never sends a manifest.
export async function connectInstanceReceiver(alias: string, serverId: string, source: string, config?: string,
  delivery?: Delivery) {
  const child = openReceiver(alias, config);
  const closed = Promise.withResolvers<boolean>();
  let failed = false, ended = false;
  const fail = () => {
    if (failed) return;
    failed = true;
    child.stdin.destroy();
    child.stdout.destroy();
    if (!ended) child.kill();
  };
  const deadline = setTimeout(fail, 30000);
  child.once('error', fail);
  const status = deliveryStatus(child, closed.promise, fail);
  child.stdout.on('error', fail);
  child.stderr.on('error', fail);
  child.stderr.resume();
  child.once('close', code => {
    ended = true;
    closed.resolve(code === 0);
  });
  try {
    const input = new Input(child.stdout);
    const greeting = announcement(await input.record(), serverId);
    const { output, destination, availableBytes, partial } = greeting;
    if (failed || ended) throw new ReceiverError();
    if (delivery && (delivery.output !== output || delivery.destination !== destination))
      throw new InstanceTransferError('receiver-destination');
    if (availableBytes === '0') throw new InstanceTransferError('receiver-space');
    let sent: Awaited<ReturnType<typeof sendInstance>> | undefined;
    if (delivery) {
      clearTimeout(deadline);
      status.approve();
      sent = await sendInstance(greeting, source, delivery.database, input, child.stdin);
    } else await reviewInstanceSource(source, greeting);
    child.stdin.end();
    const result = await input.record();
    if (!await input.eof() || !await closed.promise || failed || child.stdin.errored) throw new ReceiverError();
    let pendingLogins: number | undefined;
    if (sent) {
      if (result.verified !== true || result.serverId !== serverId || result.output !== output ||
        result.generation !== sent.generation || result.streamSha256 !== sent.streamSha256 ||
        result.tables !== nativeModel.tables.length || typeof result.pendingLogins !== 'number' ||
        !Number.isSafeInteger(result.pendingLogins) || result.pendingLogins < 0) throw new ReceiverError();
      pendingLogins = result.pendingLogins;
    } else if (result.review !== true) throw new ReceiverError();
    return { alias, serverId, output, destination, availableBytes, partial, ...sent, pendingLogins };
  } catch (error) {
    if (error instanceof InstanceTransferError) throw error;
    await status.check();
    throw new ReceiverError();
  } finally {
    clearTimeout(deadline);
    if (!ended) fail();
    await closed.promise;
  }
}

function parse(line: string) {
  let obj: unknown;
  try { obj = JSON.parse(line); } catch { throw new ReceiverError(); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new ReceiverError();
  return obj as Record<string, unknown>;
}

/** Require a receiver announcement before sending a single database byte.
 * A review closes stdin immediately and the receiver creates no file. */
export async function exchangeWithReceiver(child: ChildProcessWithoutNullStreams, alias: string,
  serverId: string, delivery?: Delivery) {
  const announced = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const deadline = setTimeout(() => fail(), 30000);
  let failed = false, ended = false, input = '';
  function fail() {
    if (failed) return;
    failed = true;
    announced.resolve();
    child.stdin.destroy();
    if (!ended) child.kill();
  }
  child.once('error', fail);
  const status = deliveryStatus(child, closed.promise, fail);
  child.stdout.on('error', fail);
  child.stderr.on('error', fail);
  child.stderr.resume();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (text: string) => {
    input += text;
    if (input.length > 32768) fail();
    if (input.includes('\n')) announced.resolve();
  });
  child.once('close', code => {
    ended = true;
    if (code !== 0) fail();
    closed.resolve();
    announced.resolve();
  });
  try {
    await announced.promise;
    clearTimeout(deadline);
    if (failed || ended || !input.endsWith('\n') || input.indexOf('\n') !== input.length - 1) throw new ReceiverError();
    const hello = parse(input);
    const { output, destination, availableBytes } = hello;
    if (hello.receiver !== 'MediaManager' || hello.serverId !== serverId || typeof output !== 'string' ||
      !output || output.length > 2048 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(output) ||
      !(path.posix.isAbsolute(output) || path.win32.isAbsolute(output)) ||
      typeof destination !== 'string' || !digestPattern.test(destination) ||
      typeof availableBytes !== 'string' || !/^(?:0|[1-9]\d{0,30})$/u.test(availableBytes)) throw new ReceiverError();
    if (delivery && (delivery.output !== output || delivery.destination !== destination))
      throw new InstanceTransferError('receiver-destination');
    if (availableBytes === '0') throw new InstanceTransferError('receiver-space');
    input = '';
    let streamSha256: string | undefined;
    if (delivery) {
      status.approve();
      streamSha256 = await sendJellyfinDatabase(delivery.database, serverId, bytes => new Promise<void>((resolve, reject) => {
        if (failed || ended || input) return reject(new ReceiverError());
        child.stdin.write(bytes, error => error ? reject(new ReceiverError()) : resolve());
      }));
    }
    child.stdin.end();
    await closed.promise;
    if (failed || child.stdin.errored) throw new ReceiverError();
    const result = parse(input);
    if (result.destination !== destination) throw new ReceiverError();
    if (delivery ? result.verified !== true || result.serverId !== serverId ||
      result.output !== output || result.streamSha256 !== streamSha256 || result.tables !== nativeModel.tables.length
      : result.review !== true) throw new ReceiverError();
    const pendingLogins = result.pendingLogins;
    if (delivery && (typeof pendingLogins !== 'number' || !Number.isSafeInteger(pendingLogins) || pendingLogins < 0))
      throw new ReceiverError();
    return { alias, serverId, output, destination, availableBytes, streamSha256, pendingLogins };
  } catch (error) {
    await status.check();
    throw error;
  } finally {
    clearTimeout(deadline);
    if (!ended) fail();
    await closed.promise;
  }
}
