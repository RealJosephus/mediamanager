import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tap, type TestEvent } from 'node:test/reporters';
import { isJsonObject } from './json-object.ts';
import { readTestSelection } from './test-selection.ts';

function logicalPath(filename: string, root: string) {
  return path.relative(root, filename).replaceAll('\\', '/');
}

export const progressPrefix = '[mediamanager-test-progress] ';
export const progressLineLimit = 2048;

// Keep names, diagnostics, errors and arbitrary stdout/stderr exclusively in TAP.
// The same validator is used before emitting and before forwarding progress.
export function progressRecord(value: unknown, selected: ReadonlySet<string>) {
  if (!isJsonObject(value) || typeof value.event !== 'string' || typeof value.kind !== 'string'
    || !['start', 'passed', 'failed', 'skipped', 'todo'].includes(value.event)
    || !['file', 'test'].includes(value.kind) || typeof value.file !== 'string'
    || value.file.length > 1024 || !selected.has(value.file)
    || typeof value.line !== 'number' || !Number.isSafeInteger(value.line) || value.line < 0
    || typeof value.column !== 'number' || !Number.isSafeInteger(value.column) || value.column < 0) return null;
  return { event: value.event, kind: value.kind, file: value.file, line: value.line, column: value.column,
    ...(typeof value.durationMs === 'number' && Number.isFinite(value.durationMs) && value.durationMs >= 0
      ? { durationMs: Math.round(value.durationMs) } : {}) };
}

export function testProgress({ type, data }: { type: string; data?: unknown }, root: string, selected: ReadonlySet<string>) {
  if (type !== 'test:dequeue' && type !== 'test:complete') return null;
  if (!isJsonObject(data) || data.nesting !== 0 || typeof data.file !== 'string' || !data.file
    || typeof data.name !== 'string') return null;
  const filename = logicalPath(data.file, root);
  const eventName = path.isAbsolute(data.name) ? logicalPath(data.name, root)
    : String(data.name).replaceAll('\\', '/');
  const kind = data.line === 1 && data.column === 1 && eventName === filename ? 'file' : 'test';
  const details = isJsonObject(data.details) ? data.details : undefined;
  const state = type === 'test:dequeue' ? 'start' : data.skip ? 'skipped' : data.todo ? 'todo'
    : details?.passed === true ? 'passed' : 'failed';
  return progressRecord({ event: state, kind, file: filename, line: data.line ?? 0, column: data.column ?? 0,
    ...(type === 'test:complete' ? { durationMs: details?.duration_ms } : {}) }, selected);
}

export default async function* registrationReporter(source: AsyncIterable<TestEvent>) {
  const output = process.env.MEDIAMANAGER_TEST_REGISTRATION_OUTPUT;
  const root = process.env.MEDIAMANAGER_TEST_REGISTRATION_ROOT;
  if (!output || !root) throw new Error('Registration reporter environment is incomplete.');
  const { files } = await readTestSelection(process.env.MEDIAMANAGER_TEST_SELECTION_FILE,
    process.env.MEDIAMANAGER_TEST_SELECTION_SHA256);
  const selected = files.map(filename => logicalPath(path.resolve(root, filename), root));
  const selectedSet = new Set(selected);
  const registrations = new Map(selected.map(filename => [filename, 0]));
  async function* observed(root: string) {
    for await (const event of source) {
      if (process.env.GITHUB_ACTIONS === 'true') {
        const progress = testProgress(event, root, selectedSet);
        if (progress) {
          const line = progressPrefix + JSON.stringify(progress) + '\n';
          if (line.length <= progressLineLimit) process.stderr.write(line);
        }
      }
      if (event.type === 'test:enqueue' && event.data?.file) {
        const filename = logicalPath(event.data.file, root);
        const eventName = path.isAbsolute(event.data.name) ? logicalPath(event.data.name, root)
          : String(event.data.name).replaceAll('\\', '/');
        const syntheticFileWrapper = selectedSet.has(filename) && event.data.line === 1 && event.data.column === 1
          && eventName === filename;
        const count = registrations.get(filename);
        if (count !== undefined && !syntheticFileWrapper) {
          registrations.set(filename, count + 1);
        }
      }
      yield event;
    }
  }
  try { yield* tap(observed(root)); }
  finally {
    const files = [...registrations].map(([filename, count]) => ({ path: filename, registrations: count }));
    const result = { schemaVersion: 1, files, missing: files.filter(entry => entry.registrations === 0).map(entry => entry.path) };
    await writeFile(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  }
}
