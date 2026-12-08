import { parentPort, workerData } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';
import koffi from 'koffi';

export interface LinuxRenameWorkerData {
  number: number;
  currentDirectory: number;
  renameNoReplace: number;
}

export interface LinuxRenameRequest {
  source: string;
  target: string;
  channel: MessagePort;
}

export type LinuxRenameReply = { status: number; errno: number | undefined; error?: never }
  | { error: unknown; status?: never; errno?: never };

// Koffi runs variadic calls synchronously. An owned worker keeps filesystem I/O off the server thread.
const syscall: (number: number, ...arguments_: Array<number | string>) => number =
  koffi.load(null).func('long syscall(long number, ...)');
const { number, currentDirectory, renameNoReplace }: LinuxRenameWorkerData = workerData;

if (!parentPort) throw new Error('The Linux exclusive rename entry point requires a worker.');
parentPort.on('message', ({ source, target, channel }: LinuxRenameRequest) => {
  try {
    const status = syscall(number, 'long', currentDirectory, 'str', source, 'long', currentDirectory,
      'str', target, 'long', renameNoReplace, 'long', 0);
    channel.postMessage({ status, errno: status === 0 ? undefined : koffi.errno() } satisfies LinuxRenameReply);
  } catch (error) {
    channel.postMessage({ error } satisfies LinuxRenameReply);
  } finally {
    channel.close();
  }
});
