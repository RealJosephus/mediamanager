import path from 'node:path';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { recordOracle } from '../validation/oracle.ts';
import { withRuntimePaths } from '../runtime-paths.ts';
import { parseJsonDateTime } from '../../src/http/json-date-time.js';

const [output, candidate] = process.argv.slice(2);
if (![output, candidate].every(value => value && path.isAbsolute(value))) {
  throw new Error('Usage: node tools/compat/check-password-reset-files.ts NEW_ABSOLUTE_EVIDENCE_DIRECTORY CANDIDATE_EVIDENCE_DIRECTORY');
}
const fixture = path.resolve('tests/http/fixtures/password-reset');
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const names = ['local', 'anonymous-local', 'case-name', 'unicode-name', 'unknown-reset-provider', 'with-schedules', 'save-user-failure', 'generated-pin-flow'];
interface ObservedFile { name: string; directory: boolean; bytesBase64: string; text: string }
interface Candidate { ProgramData: string; observations: { files: ObservedFile[] }[] }
interface Reader {
  actualDefaultProviderReader: boolean; inputSha256: string; type: string;
  readings: { name: string; sha256: string; value: { ExpirationDate: string; [key: string]: unknown } }[];
  assemblies: { filename: string; sha256: string }[];
}
type Source = { filename: string; sha256: string };
const sources: Source[] = [];
const entries: { name: string; filename: string; bytesBase64: string; source: Source }[] = [];
for (const name of names) {
  const filename = path.join(candidate, 'password-reset', name + '.json'), bytes = await readFile(filename), row: Candidate = JSON.parse(bytes.toString('utf8'));
  const source = { filename, sha256: hash(bytes) };
  sources.push(source);
  const file = row.observations.flatMap(observation => observation.files).find(file => !file.directory && file.bytesBase64
    && JSON.parse(file.text)?.PinFile?.startsWith(row.ProgramData));
  assert.ok(file, name);
  const produced = Buffer.from(file.bytesBase64, 'base64'); assert.equal(produced.toString('utf8'), file.text);
  assert.match(JSON.parse(produced.toString('utf8')).Pin, /^[0-9A-F]{2}(?:-[0-9A-F]{2}){3}$/u);
  entries.push({ name, filename: file.name, bytesBase64: file.bytesBase64, source });
}
const producers = withRuntimePaths(['src/users/password-reset-service.ts', 'src/users/native.ts', 'src/core/identity.ts']);
const producerSources = await Promise.all(producers.map(async filename => ({ filename, sha256: hash(await readFile(filename)) })));
await mkdir(output);
const manifest = path.join(output, 'manifest.json'), inputBytes = Buffer.from(JSON.stringify(entries, null, 2) + '\n');
await writeFile(manifest, inputBytes, { flag: 'wx' });
const record = await recordOracle({ project: path.join(fixture, 'Oracle.csproj'), output: path.join(output, 'oracle'),
  args: ['read-files', manifest, '{output}/read-files.json'] });
const rawReading = path.join(output, 'oracle/read-files.json'), readerBytes = await readFile(rawReading), reader: Reader = JSON.parse(readerBytes.toString('utf8'));
assert.equal(reader.actualDefaultProviderReader, true); assert.equal(reader.inputSha256, hash(inputBytes));
assert.equal(reader.type, 'Jellyfin.Server.Implementations.Users.DefaultPasswordResetProvider+SerializablePasswordReset');
assert.deepEqual(reader.readings.map(row => row.name), names);
for (const reading of reader.readings) {
  const entry = entries.find(row => row.name === reading.name);
  assert.ok(entry, reading.name);
  const bytes = Buffer.from(entry.bytesBase64, 'base64'), expected = JSON.parse(bytes.toString('utf8'));
  assert.equal(reading.sha256, hash(bytes));
  const { ExpirationDate: actualDate, ...actual } = reading.value, { ExpirationDate: expectedDate, ...values } = expected;
  assert.deepEqual(actual, values); assert.equal(parseJsonDateTime(actualDate).ticks, parseJsonDateTime(expectedDate).ticks);
}
for (const source of [...sources, ...producerSources, ...reader.assemblies]) assert.equal(hash(await readFile(source.filename)), source.sha256);
const proof = { rawReading, readingSha256: hash(readerBytes), manifest, manifestSha256: hash(inputBytes),
  record: path.join(output, 'oracle/record.json'), build: record.build, process: record.process,
  oracleSources: record.sourceFiles.map(row => ({ filename: path.basename(row.filename), sha256: row.sha256 })),
  sources, producerSources, actualDefaultProviderReader: true, cases: entries.length, phaseAcceptance: false };
await writeFile(path.join(fixture, 'consumer.json'), JSON.stringify(proof, null, 2) + '\n');
console.log(JSON.stringify({ output, passed: true, cases: entries.length }));
