import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { failureProperty } from '../core/operation-failure.js';

type StateFileHandle = Pick<fs.FileHandle, 'close' | 'writeFile'>;
type StateFileContents = Parameters<StateFileHandle['writeFile']>[0];

export interface LiveTvStateFileSystem {
  mkdir(directory: string, options: { recursive: true }): Promise<unknown>;
  open(filename: string, flags: 'wx'): Promise<StateFileHandle>;
  rm(filename: string, options: { force: true }): Promise<void>;
}

export interface LiveTvStateFileReplacement {
  filename: string;
  temporary: string;
  published: boolean;
}

export function liveTvStateFileFailure(errors: readonly unknown[]): unknown {
  if (errors.length === 1) return errors[0];
  const primary = errors[0];
  let message = 'Live TV state file operation and cleanup failed.';
  try { if (primary instanceof Error && typeof primary.message === 'string') message = primary.message; }
  catch { /* Diagnostic properties cannot replace the original failure. */ }
  const diagnostics = ['code', 'status', 'statusCode'] as const;
  const failure: AggregateError & Partial<Record<(typeof diagnostics)[number], unknown>> = new AggregateError(errors, message, { cause: primary });
  for (const key of diagnostics) {
    try { const value = failureProperty(primary, key); if (value !== undefined) failure[key] = value; }
    catch { /* Retain the original failure even if one diagnostic getter throws. */ }
  }
  return failure;
}

/** Close each staged output before publication and remove only owned files. */
export async function stageLiveTvStateFile(directory: string, name: string, bytes: StateFileContents,
  fileSystem: LiveTvStateFileSystem = fs): Promise<LiveTvStateFileReplacement> {
  await fileSystem.mkdir(directory, { recursive: true });
  const filename = path.join(directory, name), temporary = path.join(directory, `.${name}.${randomUUID()}.tmp`);
  let handle: StateFileHandle | undefined;
  const errors: unknown[] = [];
  try {
    handle = await fileSystem.open(temporary, 'wx');
    await handle.writeFile(bytes);
  } catch (error) { errors.push(error); }
  if (handle) {
    try { await handle.close(); } catch (error) { errors.push(error); }
    if (errors.length) try { await fileSystem.rm(temporary, { force: true }); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw liveTvStateFileFailure(errors);
  return { filename, temporary, published: false };
}

export async function removeUnpublishedLiveTvStateFiles(replacements: Iterable<LiveTvStateFileReplacement>,
  fileSystem: Pick<LiveTvStateFileSystem, 'rm'> = fs): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (const replacement of replacements) if (!replacement.published) {
    try { await fileSystem.rm(replacement.temporary, { force: true }); } catch (error) { errors.push(error); }
  }
  return errors;
}
