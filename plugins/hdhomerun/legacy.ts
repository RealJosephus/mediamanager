import { randomInt } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { createConnection, isIPv4 } from 'node:net';
import type { Socket } from 'node:net';
import type { ReadableStreamDefaultController } from 'node:stream/web';
import { crc32 } from 'node:zlib';

const port = 65001;
const rtpHeaderBytes = 12;
const unavailable = (message: string) => Object.assign(new Error(message), { status: 409 });

interface ControlConnection {
  socket: Socket;
  getReading(): AsyncIterator<Buffer, unknown> | undefined;
  getPending(): Buffer;
  setPending(value: Buffer): void;
}

function controlRequest(tuner: number, name: string, value?: string, lock?: number): Buffer {
  const text = (tag: number, text: string) => {
    const bytes = Buffer.from(text + '\0');
    return Buffer.concat([Buffer.from([tag, bytes.length]), bytes]);
  };
  const fields = [text(3, `/tuner${tuner}/${name}`)];
  if (value !== undefined) fields.push(text(4, value));
  if (lock !== undefined) {
    const key = Buffer.from([21, 4, 0, 0, 0, 0]);
    key.writeUInt32BE(lock, 2);
    fields.push(key);
  }
  const body = Buffer.concat(fields), packet = Buffer.alloc(body.length + 8);
  packet.writeUInt16BE(4); packet.writeUInt16BE(body.length, 2); body.copy(packet, 4);
  packet.writeUInt32LE(crc32(packet.subarray(0, -4)), packet.length - 4);
  return packet;
}

function controlValue(packet: Buffer): string | null {
  if (packet.readUInt16BE() !== 5 || packet.readUInt32LE(packet.length - 4) !== crc32(packet.subarray(0, -4))) return null;
  const nameEnd = 6 + packet[5];
  if (packet[4] !== 3 || packet[nameEnd] !== 4) return null;
  const valueLength = packet[nameEnd + 1];
  if (!valueLength) return null;
  const end = nameEnd + 2 + valueLength;
  if (end > packet.length - 4 || packet[end - 1] !== 0) return null;
  return packet.toString('utf8', nameEnd + 2, end - 1);
}

/** Tune a configured legacy HDHomeRun through its TCP control protocol and
 * hand the received transport bytes to the same retained input as HTTP tuners. */
export async function openLegacyStream(deviceUrl: string, channelUrl: string, numTuners: number, signal: AbortSignal): Promise<Response> {
  const host = new URL(deviceUrl).hostname;
  if (!isIPv4(host)) throw unavailable('Legacy HDHomeRun requires an IPv4 device address.');
  const channel = /\/ch(\d+)-?(\d*)/u.exec(channelUrl);
  const possibleCommands: [string, string | undefined][] = [['channel', channel?.[1]], ['program', channel?.[2]]];
  const commands = possibleCommands.filter((command): command is [string, string] => Boolean(command[1]));
  const tcp = createConnection({ host, port });
  tcp.on('error', () => {});
  const udp = createSocket('udp4');
  const key = randomInt(1, 0x80000000);
  let tuner: number | undefined, reading: AsyncIterator<Buffer, unknown> | undefined, pending: Buffer = Buffer.alloc(0);
  let udpOpened = false, udpClosing = false, closeWork: Promise<void> | undefined, deadline: ReturnType<typeof setTimeout> | undefined;
  const udpClosed = Promise.withResolvers<void>();
  udp.once('close', udpClosed.resolve);
  const closeUdp = () => {
    if (udpClosing) return;
    udpClosing = true;
    try { udp.close(); } catch { udpClosed.resolve(); }
  };
  const connectSignal = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  const exchangeWith = async (connection: ControlConnection, index: number, name: string, value: string | undefined,
    lock: number | undefined, active: AbortSignal): Promise<string | null> => {
    active.throwIfAborted();
    const { socket } = connection;
    const abort = () => socket.destroy();
    active.addEventListener('abort', abort, { once: true });
    try {
      await new Promise<void>((resolve, reject) => socket.write(controlRequest(index, name, value, lock), error => error ? reject(error) : resolve()));
      let buffer = connection.getPending();
      const iter = connection.getReading();
      while (buffer.length < 4 || buffer.length < buffer.readUInt16BE(2) + 8) {
        if (!iter) throw new TypeError("Cannot read properties of undefined (reading 'next')");
        const next = await iter.next();
        active.throwIfAborted();
        if (next.done) throw unavailable('The HDHomeRun control connection ended.');
        buffer = Buffer.concat([buffer, next.value]);
      }
      const length = buffer.readUInt16BE(2) + 8, packet = buffer.subarray(0, length);
      connection.setPending(buffer.subarray(length));
      return controlValue(packet);
    } finally { active.removeEventListener('abort', abort); }
  };
  const primaryConnection: ControlConnection = {
    socket: tcp,
    getReading: () => reading,
    getPending: () => pending,
    setPending: value => { pending = value; },
  };
  const exchange = (index: number, name: string, value: string | undefined, lock: number | undefined, active: AbortSignal) =>
    exchangeWith(primaryConnection, index, name, value, lock, active);
  const release = async () => {
    if (tuner === undefined) return;
    const lockedTuner = tuner;
    tuner = undefined;
    const active = AbortSignal.timeout(5000);
    let control: ControlConnection | null = !tcp.destroyed && tcp.writable && reading ? primaryConnection : null;
    let reconnectSocket: Socket | undefined;
    const ensureControl = async (): Promise<ControlConnection> => {
      if (control && !control.socket.destroyed && control.socket.writable) return control;
      reconnectSocket?.destroy();
      reconnectSocket = createConnection({ host, port });
      reconnectSocket.on('error', () => {});
      await once(reconnectSocket, 'connect', { signal: active });
      const iter: AsyncIterator<Buffer, unknown> = reconnectSocket[Symbol.asyncIterator]();
      let buffer: Buffer = Buffer.alloc(0);
      control = {
        socket: reconnectSocket,
        getReading: () => iter,
        getPending: () => buffer,
        setPending: value => { buffer = value; },
      };
      return control;
    };
    const sendRelease = async (name: string, value: string) => {
      const current = await ensureControl();
      try { return await exchangeWith(current, lockedTuner, name, value, key, active); }
      catch (error) {
        if (current.socket !== tcp || active.aborted) throw error;
        control = null;
        const fresh = await ensureControl();
        return exchangeWith(fresh, lockedTuner, name, value, key, active);
      }
    };
    try { await sendRelease('target', 'none'); }
    finally {
      try { await sendRelease('lockkey', 'none'); }
      finally { reconnectSocket?.destroy(); }
    }
  };
  const close = () => closeWork ??= (async () => {
    clearTimeout(deadline);
    signal.removeEventListener('abort', onAbort);
    closeUdp();
    try { await release(); }
    finally {
      tcp.destroy();
      await udpClosed.promise;
    }
  })();
  // ReadableStream invokes start synchronously before the UDP listener is attached.
  let stream!: ReadableStreamDefaultController<Buffer>;
  const end = (error: unknown) => {
    try { stream?.error(error); } catch { /* The reader already closed. */ }
    void close().catch(() => {});
  };
  const onAbort = () => end(signal.reason);
  udp.on('error', error => { if (udpOpened) end(error); });
  const timeout = () => end(Object.assign(new Error('The HDHomeRun sent no RTP data.'), { name: 'TimeoutError' }));
  try {
    await once(tcp, 'connect', { signal: connectSignal });
    reading = tcp[Symbol.asyncIterator]();
    const listening = once(udp, 'listening', { signal: connectSignal });
    udp.bind(0, '0.0.0.0');
    await listening;
    udpOpened = true;
    const body = new ReadableStream<Buffer>({
      start(controller) { stream = controller; },
      cancel: close,
    }, { highWaterMark: 16 * 1024 * 1024, size: chunk => chunk?.length ?? 0 });
    udp.on('message', (packet, remote) => {
      if (remote.address !== host || packet.length <= rtpHeaderBytes || closeWork) return;
      if ((stream.desiredSize ?? 0) <= 0) { end(unavailable('The HDHomeRun RTP reader fell behind.')); return; }
      clearTimeout(deadline); deadline = setTimeout(timeout, 30000).unref();
      stream.enqueue(packet.subarray(rtpHeaderBytes));
    });
    for (let index = 0; index < numTuners; index++) {
      if ((await exchange(index, 'lockkey', undefined, undefined, connectSignal))?.toLowerCase() !== 'none') continue;
      if (await exchange(index, 'lockkey', String(key), undefined, connectSignal) === null) continue;
      tuner = index;
      let tuned = true;
      for (const [name, value] of commands) {
        if (await exchange(index, name, value, key, connectSignal) === null) { tuned = false; break; }
      }
      const target = `rtp://${tcp.localAddress}:${udp.address().port}`;
      if (tuned && await exchange(index, 'target', target, key, connectSignal) !== null) {
        signal.addEventListener('abort', onAbort, { once: true });
        signal.throwIfAborted();
        if (!deadline) deadline = setTimeout(timeout, 30000).unref();
        return new Response(body, { headers: { 'Content-Type': 'video/mp2t' } });
      }
      await release();
    }
    throw unavailable('No HDHomeRun tuners are available.');
  } catch (error) {
    try { await close(); }
    catch (cleanup) {
      const failure: Readonly<Record<string, unknown>> = Object(error);
      throw new AggregateError([error, cleanup], failure.message === undefined ? undefined : String(failure.message), { cause: error });
    }
    throw error;
  }
}
