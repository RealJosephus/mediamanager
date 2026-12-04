import { isCliEntry } from '../cli-entry.ts';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { run } from 'node:test';
import registrationReporter, { progressLineLimit, progressPrefix, testProgress } from './tap-registration-reporter.ts';
import { readTestSelection } from './test-selection.ts';
import { fileTestDiagnostics } from './file-test-diagnostics.ts';
import { isJsonObject } from './json-object.ts';

interface TestCompletionSource {
  on(event: 'test:complete', listener: (data: unknown) => void): void;
  removeListener(event: 'test:complete', listener: (data: unknown) => void): void;
}

export function observeFileFailures(source: TestCompletionSource, files: readonly string[], {
  environment = process.env, write = text => process.stderr.write(text),
}: { environment?: NodeJS.ProcessEnv; write?: (text: string) => unknown } = {}) {
  const root = environment.MEDIAMANAGER_TEST_REGISTRATION_ROOT;
  if (environment.GITHUB_ACTIONS !== 'true' || !root || !path.isAbsolute(root)) return () => {};
  const selected = new Set(files.map(filename => path.relative(root, path.resolve(root, filename)).replaceAll('\\', '/')));
  const listener = (data: unknown) => {
    try {
      if (!isJsonObject(data) || !isJsonObject(data.details) || data.details.passed !== false
        || (data.skip !== undefined && data.skip !== false)
        || (data.todo !== undefined && data.todo !== false)) return;
      const record = testProgress({ type: 'test:complete', data }, root, selected);
      if (record?.kind !== 'file' || record.event !== 'failed') return;
      // Only the direct native listener confirms passed=false. Ordered reporter
      // output can remain buffered behind an unfinished earlier file.
      const line = progressPrefix + JSON.stringify({ ...record, passed: false }) + '\n';
      if (line.length <= progressLineLimit) write(line);
    } catch { /* Observability cannot replace native execution or its outcome. */ }
  };
  source.on('test:complete', listener);
  return () => source.removeListener('test:complete', listener);
}

function interleaveDirectories(files: readonly string[]) {
  const directories = new Map<string, string[]>();
  for (const filename of files) {
    const directory = path.dirname(filename);
    const group = directories.get(directory);
    if (group) group.push(filename);
    else directories.set(directory, [filename]);
  }
  const groups = [...directories.values()], ordered = [];
  for (let index = 0; ordered.length < files.length; index++) {
    for (const group of groups) if (index < group.length) ordered.push(group[index]);
  }
  return ordered;
}

export async function launchSelectedTests(filename: string, expectedSha256: string) {
  const selection = await readTestSelection(filename, expectedSha256);
  const diagnostics = await fileTestDiagnostics(selection.files);
  // Nearby fixtures often share an exclusive resource. Give independent
  // directories work before their waiters occupy every process slot.
  const files = selection.concurrency > 1 ? interleaveDirectories(selection.files) : selection.files;
  const source = run({ files, concurrency: selection.concurrency, isolation: 'process', forceExit: false });
  const stopObserving = observeFileFailures(source, selection.files);
  diagnostics.observe(source);
  source.on('test:summary', summary => { if (!summary.success) process.exitCode = 1; });
  try { await pipeline(source, registrationReporter, process.stdout); }
  finally { stopObserving(); await diagnostics.close(); }
}

if (isCliEntry(import.meta)) {
  launchSelectedTests(process.argv[2], process.argv[3]).catch(error => { console.error(error); process.exitCode = 1; });
}
