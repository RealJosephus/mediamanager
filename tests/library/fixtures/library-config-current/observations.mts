import assert from 'node:assert/strict';
import { decodeNativeText } from '../../../../src/core/native-text.js';
import { deserializeLibraryOptions } from '../../../../src/library/options.js';

interface MutationFile { path: string; bytes: string | Uint8Array }
interface MutationCall { action: string }
interface MutationState {
  operationFailed: boolean;
  state: string;
  calls: readonly MutationCall[];
  folders: readonly object[];
  reopenedFolders: readonly object[];
  files: readonly MutationFile[];
  contentTypes: unknown;
  directories: readonly string[];
  options: unknown;
  coldOptions: unknown;
  beforeOptions: unknown;
  cache: { wasPrimed: boolean };
}
type AdmissionFailure = { succeeded: false; error: { code?: unknown; type?: string; message: unknown } };
export interface FileAdmission {
  read: { succeeded: true; bytes: string } | AdmissionFailure;
  operation: { succeeded: true } | AdmissionFailure;
}
export interface AccessibleControl extends MutationState {
  beforeFiles: readonly MutationFile[];
  beforeDirectories: readonly string[];
  beforeFolders: readonly object[];
}

function normalizeText(value: string, state: string) {
  const text = value.replaceAll(state, '{state}');
  return /^(?:\{state\}|%AppDataPath%|%MetadataPath%)/u.test(text) ? text.replaceAll('\\', '/') : text;
}

function normalizeObject(value: object, state: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, normalizeMutation(entry, state)]));
}

export function normalizeMutation(value: unknown, state: string): unknown {
  if (typeof value === 'string') return normalizeText(value, state);
  if (Array.isArray(value)) return value.map(entry => normalizeMutation(entry, state));
  if (value && typeof value === 'object') return normalizeObject(value, state);
  return value;
}

export function mutationFiles(files: readonly MutationFile[]) {
  return files.map(entry => {
    const bytes = typeof entry.bytes === 'string' ? Buffer.from(entry.bytes, 'base64') : entry.bytes;
    return { path: entry.path.replaceAll('\\', '/'), content: entry.path.endsWith('options.xml')
      ? deserializeLibraryOptions(decodeNativeText(bytes)) : decodeNativeText(bytes) };
  }).sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

function normalizedFiles(files: readonly MutationFile[], state: string) {
  return mutationFiles(files).map(file => ({ path: normalizeText(file.path, state), content: normalizeMutation(file.content, state) }));
}

export function mutationObservation(row: MutationState) {
  const state = row.state;
  return { failure: row.operationFailed,
    calls: row.calls.map(call => ({ ...normalizeObject(call, state), action: call.action })),
    folders: row.folders.map(folder => normalizeObject(folder, state)),
    reopenedFolders: row.reopenedFolders.map(folder => normalizeObject(folder, state)),
    files: normalizedFiles(row.files, state),
    contentTypes: normalizeMutation(row.contentTypes, state),
    directories: row.directories.map(value => normalizeText(value.replaceAll('\\', '/'), state)).sort(),
    options: normalizeMutation(row.options, state), coldOptions: normalizeMutation(row.coldOptions, state),
    primedOptions: normalizeMutation(row.beforeOptions, state), cachePrimed: row.cache.wasPrimed };
}

/** A measured refusal retains the completed mutation prefix. */
export function mutationAccessExpectation(control: AccessibleControl, sample: { lockOptions?: boolean; lockDelete?: boolean },
  admission: FileAdmission, defaults: unknown) {
  assert.equal(typeof admission.operation.succeeded, 'boolean');
  assert.equal(typeof admission.read.succeeded, 'boolean');
  const expected = mutationObservation(control);
  assert.equal(expected.failure, false, 'The independent accessible control must complete the full mutation.');
  if (admission.operation.succeeded) return expected;
  expected.failure = true;
  const beforeFiles = normalizedFiles(control.beforeFiles, control.state);
  if (sample.lockOptions) {
    expected.calls = expected.calls.filter(entry => entry.action !== 'options-updated');
    const original = beforeFiles.find(entry => entry.path.endsWith('/options.xml'));
    assert.ok(original);
    expected.files = expected.files.map(entry => entry.path === original.path ? original : entry);
    expected.coldOptions = expected.primedOptions;
    expected.reopenedFolders = expected.reopenedFolders.map(folder => ({ ...folder, LibraryOptions: expected.coldOptions }));
  } else {
    assert.equal(sample.lockDelete, true);
    expected.calls = expected.calls.filter(entry => entry.action !== 'invalidate');
    expected.files = beforeFiles;
    expected.directories = control.beforeDirectories.map(value => value.replaceAll('\\', '/')).sort();
    expected.options = structuredClone(defaults);
    expected.coldOptions = structuredClone(defaults);
    expected.folders = control.beforeFolders.map(folder => ({ ...normalizeObject(folder, control.state), LibraryOptions: structuredClone(defaults) }));
    expected.reopenedFolders = structuredClone(expected.folders);
  }
  return expected;
}
