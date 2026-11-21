import { failureProperty } from '../../../../src/core/operation-failure.js';
import { parentPort, workerData } from 'node:worker_threads';
import { recordOracle } from '../../../../tools/validation/oracle.ts';

try {
  const record = await recordOracle(workerData);
  parentPort!.postMessage({ ok: true, record });
} catch (error) {
  parentPort!.postMessage({ ok: false, error: { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') } });
} finally { parentPort!.close(); }
