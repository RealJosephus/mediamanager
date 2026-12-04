import { failureProperty } from '../../../../src/core/operation-failure.js';
import { parentPort, workerData } from 'node:worker_threads';
import { recordOracle } from '../../../../tools/validation/oracle.ts';

try { parentPort!.postMessage({ record: await recordOracle(workerData) }); }
catch (error) { parentPort!.postMessage({ error: { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') } }); }
finally { parentPort!.close(); }
