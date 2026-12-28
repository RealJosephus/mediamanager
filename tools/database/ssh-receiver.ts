import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { nativeModel } from '../../src/database/model.js';
import { sendJellyfinDatabase } from '../../src/migration/jellyfin-stream.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';

export type Receiver = { alias: string; output: string; availableBytes: string; serverId: string };
type Delivery = { output: string; database: PostgresDatabase };
export class ReceiverError extends Error {
  constructor() { super('Check the configured SSH receiver, destination, server identity and connection.'); }
}

export function receiverName(name?: string) {
  return name && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(name) ? name : undefined;
}

// Only the service operator can select the SSH configuration, identity,
// known hosts and fixed RemoteCommand. No shell or client-supplied arguments.
export function connectReceiver(alias: string, serverId: string, config?: string, delivery?: Delivery) {
  if (!receiverName(alias) || config !== undefined && (!path.isAbsolute(config) || /[\r\n\0]/.test(config) ||
    path.resolve(config).startsWith('\\\\'))) throw new ReceiverError();
  const env: NodeJS.ProcessEnv = {};
  for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'HOME', 'TEMP', 'TMP', 'LANG'])
    if (process.env[name]) env[name] = process.env[name];
  const ssh = spawn('ssh', [...config ? ['-F', config] : [], '-a', '-x', '-T', '-o', 'BatchMode=yes', '-o', 'ClearAllForwardings=yes',
    '-o', 'PermitLocalCommand=no', '-o', 'StrictHostKeyChecking=yes', '-o', 'ControlPath=none',
    '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', alias],
  { env, windowsHide: true, shell: false });
  return exchangeWithReceiver(ssh, alias, serverId, delivery);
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
  child.stdin.on('error', fail);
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
    const { output, availableBytes } = hello;
    if (hello.receiver !== 'MediaManager' || hello.serverId !== serverId || typeof output !== 'string' ||
      !output || output.length > 2048 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(output) ||
      !(path.posix.isAbsolute(output) || path.win32.isAbsolute(output)) ||
      typeof availableBytes !== 'string' || !/^[1-9]\d{0,30}$/.test(availableBytes) ||
      delivery && delivery.output !== output) throw new ReceiverError();
    input = '';
    let streamSha256: string | undefined;
    if (delivery) {
      streamSha256 = await sendJellyfinDatabase(delivery.database, serverId, bytes => new Promise<void>((resolve, reject) => {
        if (failed || ended || input) return reject(new ReceiverError());
        child.stdin.write(bytes, error => error ? reject(new ReceiverError()) : resolve());
      }));
    }
    child.stdin.end();
    await closed.promise;
    if (failed) throw new ReceiverError();
    const result = parse(input);
    if (delivery ? result.verified !== true || result.serverId !== serverId ||
      result.output !== output || result.streamSha256 !== streamSha256 || result.tables !== nativeModel.tables.length
      : result.review !== true) throw new ReceiverError();
    const pendingLogins = result.pendingLogins;
    if (delivery && (typeof pendingLogins !== 'number' || !Number.isSafeInteger(pendingLogins) || pendingLogins < 0))
      throw new ReceiverError();
    return { alias, serverId, output, availableBytes, streamSha256, pendingLogins };
  } finally {
    clearTimeout(deadline);
    if (!ended) fail();
    await closed.promise;
  }
}
