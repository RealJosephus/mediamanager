import { writeFile } from 'node:fs/promises';
import { recordSyncPlay } from '../../tests/sessions/syncplay-scenario.ts';
import { stringifyNativeJson } from '../../src/core/json.js';
import { recordSyncPlayAccess } from '../../tests/sessions/syncplay-access-scenario.ts';
import { recordSyncPlayWait } from '../../tests/sessions/syncplay-wait-scenario.ts';

const [origin, output, mode] = process.argv.slice(2);
if (!origin || !output) throw new Error('Usage: record-syncplay ORIGIN NEW_OUTPUT');
const recording = await ({ access: recordSyncPlayAccess, wait: recordSyncPlayWait }[mode] ?? recordSyncPlay)(origin);
const bytes = stringifyNativeJson(recording);
if (bytes === undefined) throw new Error('The native recording is missing.');
await writeFile(output, bytes, { flag: 'wx' });
console.log(JSON.stringify({ cases: recording.records.length, messages: recording.raw.length, output }));
