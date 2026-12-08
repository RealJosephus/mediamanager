import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import { parseLosslessJson, stringifyNativeJson } from '../core/json.js';
import { failureProperty } from '../core/operation-failure.js';
import { bindTaskTriggerInfos } from './scheduled-task-binding.js';
import type { FileHandle } from 'node:fs/promises';
import type { LosslessJsonValue } from '../core/json.js';

const maximumTaskFileBytes = 1024 * 1024;

function unsafePath(message: string) {
  return Object.assign(new Error(message), { code: 'unsafe-scheduled-task-path' });
}

function samePath(left: string, right: string) {
  const comparable = (value: string) => process.platform === 'win32'
    ? path.toNamespacedPath(path.resolve(value))
    : path.resolve(value);
  left = comparable(left);
  right = comparable(right);
  return path.relative(left, right) === '' && path.relative(right, left) === '';
}

function contained(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return relative === '' || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

async function existingAncestor(filename: string) {
  let candidate = path.resolve(filename);
  while (true) {
    try { await lstat(candidate); return candidate; }
    catch (error) {
      if (failureProperty(error, 'code') !== 'ENOENT') throw error;
      const parent = path.dirname(candidate);
      if (parent === candidate) throw error;
      candidate = parent;
    }
  }
}

async function physicalDirectory(directory: string, expected?: string) {
  const resolved = path.resolve(directory);
  const metadata = await lstat(resolved);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw unsafePath(`Scheduled task directory is not a physical directory: ${directory}`);
  }
  const physical = await realpath(resolved);
  if (expected && !samePath(expected, physical)) {
    throw unsafePath(`Scheduled task directory traverses a link or junction: ${directory}`);
  }
  return physical;
}

function taskDirectory(root: string, directory: string, options: { create: true }): Promise<string>;
function taskDirectory(root: string, directory: string, options?: { create?: boolean }): Promise<string | null>;
async function taskDirectory(root: string, directory: string, { create = false } = {}) {
  const resolvedRoot = path.resolve(root);
  if (!contained(resolvedRoot, directory)) throw unsafePath(`Scheduled task directory escapes its instance root: ${directory}`);
  let rootPhysical;
  try { rootPhysical = await physicalDirectory(resolvedRoot); }
  catch (error) {
    if (failureProperty(error, 'code') !== 'ENOENT') throw error;
    const ancestor = await existingAncestor(resolvedRoot);
    const physicalAncestor = await realpath(ancestor);
    await physicalDirectory(physicalAncestor, physicalAncestor);
    if (!create) return null;
    const expectedRoot = path.resolve(physicalAncestor, path.relative(ancestor, resolvedRoot));
    await mkdir(expectedRoot, { recursive: true });
    rootPhysical = await physicalDirectory(resolvedRoot, expectedRoot);
  }
  const expected = path.resolve(rootPhysical, path.relative(resolvedRoot, directory));
  if (create) await mkdir(expected, { recursive: true });
  try { return await physicalDirectory(expected, expected); }
  catch (error) { if (!create && failureProperty(error, 'code') === 'ENOENT') return null; throw error; }
}

async function validateFile(filename: string, root: string, { missing = false } = {}) {
  const directory = path.dirname(filename);
  const directoryPhysical = await taskDirectory(root, directory);
  if (directoryPhysical == null) return null;
  const destination = path.join(directoryPhysical, path.basename(filename));
  let metadata;
  try { metadata = await lstat(destination); }
  catch (error) { if (missing && failureProperty(error, 'code') === 'ENOENT') return null; throw error; }
  if (metadata.isSymbolicLink() || !metadata.isFile()) {
    throw unsafePath(`Scheduled task document is not a physical regular file: ${filename}`);
  }
  const physical = await realpath(destination);
  if (!contained(directoryPhysical, physical)) {
    throw unsafePath(`Scheduled task document escapes its instance root: ${filename}`);
  }
  return destination;
}

function guidFilename(id: unknown) {
  if (typeof id !== 'string' || !/^[a-f\d]{32}$/iu.test(id)) {
    throw new TypeError('A native scheduled task id is required.');
  }
  const value = id.toLowerCase();
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}.js`;
}

type TaskFileBinder<Result> = (value: LosslessJsonValue, source: string) => Result;
function readJson<Result>(filename: string, root: string, options: { emptyIsNull?: boolean; bind: TaskFileBinder<Result> }): Promise<Awaited<Result> | null>;
function readJson(filename: string, root: string, options?: { emptyIsNull?: boolean }): Promise<LosslessJsonValue | null>;
async function readJson<Result>(filename: string, root: string, { emptyIsNull = false, bind }:
  { emptyIsNull?: boolean; bind?: TaskFileBinder<Result> } = {}) {
  const destination = await validateFile(filename, root, { missing: true });
  if (!destination) return null;
  let bytes;
  try { bytes = await readFile(destination); }
  catch (error) {
    if (failureProperty(error, 'code') === 'ENOENT') return null;
    throw error;
  }
  if (bytes.length > maximumTaskFileBytes) {
    throw new Error(`Scheduled task file exceeds ${maximumTaskFileBytes} bytes: ${filename}`);
  }
  if (!bytes.length) {
    if (emptyIsNull) return null;
    throw new SyntaxError(`Scheduled task file is empty: ${filename}`);
  }
  const source = bytes.toString('utf8');
  let value;
  try { value = parseLosslessJson(source); }
  catch (cause) {
    throw Object.assign(new SyntaxError(`Scheduled task JSON is invalid: ${filename}`, { cause }), {
      code: 'invalid-scheduled-task-json'
    });
  }
  return bind ? bind(value, source) : value;
}

async function atomicJson(filename: string, root: string, value: unknown) {
  const directory = path.dirname(filename);
  const directoryPhysical = await taskDirectory(root, directory, { create: true });
  await validateFile(filename, root, { missing: true });
  const basename = path.basename(filename);
  const temporary = path.join(directoryPhysical, `.${basename}.${randomUUID()}.tmp`);
  let handle: FileHandle | null | undefined;
  try {
    handle = await open(temporary, 'wx', 0o600);
    const text = stringifyNativeJson(value);
    if (text === undefined) throw new TypeError('Expected a serializable scheduled task document.');
    if (Buffer.byteLength(text) > maximumTaskFileBytes) {
      throw new Error(`Scheduled task file exceeds ${maximumTaskFileBytes} bytes: ${filename}`);
    }
    await handle.writeFile(text, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    const current = await taskDirectory(root, directory);
    if (!current || !samePath(directoryPhysical, current)) {
      throw unsafePath(`Scheduled task directory changed during persistence: ${directory}`);
    }
    await validateFile(filename, root, { missing: true });
    const destination = path.join(directoryPhysical, basename);
    for (let attempt = 0; ; attempt++) {
      try { await rename(temporary, destination); break; }
      catch (error) {
        if (process.platform !== 'win32') throw error;
        const code = failureProperty(error, 'code');
        if ((code !== 'EPERM' && code !== 'EACCES') || attempt >= 5) throw error;
        await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
      }
    }
  } finally {
    await handle?.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
  }
}

interface TaskFileStoreOptions {
  taskId?: string;
  programDataPath?: string | null;
  configurationDirectoryPath?: string | null;
  dataPath?: string | null;
}
export class ScheduledTaskFileStore {
  #closed = false;
  #closePromise: Promise<void> | undefined;
  #tail = Promise.resolve();
  #reads = new Set<Promise<unknown>>();
  configurationRoot: string;
  historyRoot: string;
  configurationPath: string;
  historyPath: string;

  constructor({ taskId, programDataPath, configurationDirectoryPath, dataPath }: TaskFileStoreOptions = {}) {
    if (typeof programDataPath !== 'string' || !path.isAbsolute(programDataPath)) {
      throw new TypeError('Scheduled task persistence requires an absolute program data path.');
    }
    configurationDirectoryPath ??= path.resolve(programDataPath, '..', 'config');
    dataPath ??= path.join(programDataPath, 'data');
    if (typeof configurationDirectoryPath !== 'string' || !path.isAbsolute(configurationDirectoryPath)
      || typeof dataPath !== 'string' || !path.isAbsolute(dataPath)) {
      throw new TypeError('Scheduled task persistence paths must be absolute.');
    }
    const filename = guidFilename(taskId);
    this.configurationRoot = path.resolve(configurationDirectoryPath);
    this.historyRoot = path.resolve(dataPath);
    this.configurationPath = path.join(configurationDirectoryPath, 'ScheduledTasks', filename);
    this.historyPath = path.join(dataPath, 'ScheduledTasks', filename);
  }

  #closedOperation() {
    return Promise.reject(Object.assign(new Error('Scheduled task persistence is closed.'), { code: 'closed' }));
  }

  #read<Result>(operation: () => Result) {
    if (this.#closed) return this.#closedOperation();
    const pending = this.#tail.then(() => {
      if (this.#closed) return this.#closedOperation();
      return operation();
    });
    this.#reads.add(pending);
    const release = () => this.#reads.delete(pending);
    void pending.then(release, release);
    return pending;
  }

  loadTriggers() {
    return this.#read(() => readJson(this.configurationPath, this.configurationRoot, {
      bind: bindTaskTriggerInfos
    }));
  }

  loadHistory() {
    return this.#read(() => readJson(this.historyPath, this.historyRoot, { emptyIsNull: true }));
  }

  #save(filename: string, root: string, value: unknown) {
    if (this.#closed) return this.#closedOperation();
    const operation = this.#tail.then(() => atomicJson(filename, root, value));
    this.#tail = operation.catch(() => {});
    return operation;
  }

  saveTriggers(value: unknown) { return this.#save(this.configurationPath, this.configurationRoot, value); }
  saveHistory(value: unknown) { return this.#save(this.historyPath, this.historyRoot, value); }
  close() {
    if (!this.#closePromise) {
      this.#closed = true;
      this.#closePromise = (async () => {
        await this.#tail;
        while (this.#reads.size) await Promise.allSettled([...this.#reads]);
      })();
    }
    return this.#closePromise;
  }
}

export const scheduledTaskFilename = guidFilename;
