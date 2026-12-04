import { parentPort, workerData } from 'node:worker_threads';
import koffi from 'koffi';

// Koffi runs variadic calls synchronously. An owned worker keeps filesystem I/O off the server thread.
const syscall = koffi.load(null).func('long syscall(long number, ...)');
const { number, currentDirectory, renameNoReplace } = workerData;

parentPort.on('message', ({ source, target, channel }) => {
  try {
    const status = syscall(number, 'long', currentDirectory, 'str', source, 'long', currentDirectory,
      'str', target, 'long', renameNoReplace, 'long', 0);
    channel.postMessage({ status, errno: status === 0 ? undefined : koffi.errno() });
  } catch (error) {
    channel.postMessage({ error });
  } finally {
    channel.close();
  }
});
