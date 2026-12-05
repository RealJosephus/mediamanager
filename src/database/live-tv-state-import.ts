import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { failureProperty } from '../core/operation-failure.js';
import { quoteIdentifier as q } from './model.js';
import { indexLiveTvDocument, liveTvStateKey } from '../library/live-tv-state.js';
import { recordingRetentionVersion, refreshRecordingRetention } from './live-tv-recording-retention.js';
import type { LiveTvStateDatabase, LiveTvStateKind } from './live-tv-recording-retention.js';
import { stageLiveTvStateFile, removeUnpublishedLiveTvStateFiles, liveTvStateFileFailure } from './live-tv-state-files.js';
import type { LiveTvStateFileSystem } from './live-tv-state-files.js';

interface LiveTvProjectionFileSystem extends LiveTvStateFileSystem {
  readFile(filename: string): Promise<Buffer>;
  rename(source: string, destination: string): Promise<void>;
}

type LiveTvIndex = { issue: string | null; rows: readonly unknown[] };
type LiveTvStateDocument = LiveTvIndex & { sourceHex: string | null; sourceSha256: string | null };
type StateDocumentSet = Partial<Record<LiveTvStateKind, LiveTvStateDocument>> & { recordingRetentionVersion: number };
type ReconcileOptions = { dataPath?: string; fileSystem?: LiveTvProjectionFileSystem };
type ImportOptions = { dataPath?: string; logger?: { error?(reason: Error): unknown } };

const liveTvFiles: readonly (readonly [LiveTvStateKind, string])[] = [['timers', 'timers.json'], ['seriesTimers', 'seriestimers.json']];
const retentionKinds = liveTvFiles.map(([kind]) => kind);

function authoritativeSource(persisted: unknown, kind: LiveTvStateKind, filename: string): Buffer | null {
  const sourceHex = failureProperty(failureProperty(persisted, kind), 'sourceHex');
  const expectedHash = failureProperty(failureProperty(persisted, kind), 'sourceSha256');
  if (sourceHex === null && expectedHash === null) return null;
  if (typeof sourceHex !== 'string' || !/^([a-f0-9]{2})*$/u.test(sourceHex)
    || typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/u.test(expectedHash)) {
    throw new Error(`The authoritative Live TV state for '${filename}' is invalid.`);
  }
  const bytes = Buffer.from(sourceHex, 'hex');
  if (createHash('sha256').update(bytes).digest('hex') !== expectedHash) {
    throw new Error(`The authoritative Live TV state hash for '${filename}' is invalid.`);
  }
  return bytes;
}

/** Project PostgreSQL-owned Live TV source bytes with per-file atomic replacement. */
export async function reconcileLiveTvStateFiles(persisted: unknown, { dataPath, fileSystem = fs }: ReconcileOptions = {}): Promise<void> {
  if (!dataPath) throw new TypeError('Live TV state reconciliation requires a native data path.');
  const directory = path.join(dataPath, 'livetv');
  await fileSystem.mkdir(directory, { recursive: true });
  for (const [kind, filename] of liveTvFiles) {
    const target = path.join(directory, filename), bytes = authoritativeSource(persisted, kind, filename);
    if (bytes === null) {
      await fileSystem.rm(target, { force: true });
      continue;
    }
    let current: Buffer | undefined;
    try { current = await fileSystem.readFile(target); }
    catch (error) {
      const code = failureProperty(error, 'code');
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
    if (current?.equals(bytes)) continue;
    const replacement = await stageLiveTvStateFile(directory, filename, bytes, fileSystem);
    const errors: unknown[] = [];
    try {
      await fileSystem.rename(replacement.temporary, target);
      replacement.published = true;
    } catch (error) { errors.push(error); }
    errors.push(...await removeUnpublishedLiveTvStateFiles([replacement], fileSystem));
    if (errors.length) throw liveTvStateFileFailure(errors);
  }
}

/** One explicit native-state import per PostgreSQL database, never a query fallback. */
export async function initializeLiveTvState(database: LiveTvStateDatabase, { dataPath, logger }: ImportOptions = {}): Promise<boolean> {
  if (!dataPath) return false;
  const state = `${q(database.controlSchema)}.state`;
  const existing = await database.client.query<{ value: string }>({ text: `SELECT value FROM ${state} WHERE key = $1`, values: [liveTvStateKey] });
  if (existing.rows.length) {
    // Once imported, PostgreSQL owns these documents and the native files are
    // its exchange projection. Re-publish that projection after an interrupted
    // cross-resource mutation. A takeover/reimport uses a fresh database (or
    // explicitly removes this state key), so its native edits still import.
    let payload: unknown;
    try { payload = JSON.parse(existing.rows[0].value); }
    catch (error) { throw new Error('The authoritative Live TV state is invalid.', { cause: error }); }
    if (payload === null) throw new TypeError('The authoritative Live TV state is invalid.');
    const persisted: Record<string, unknown> = Object(payload);
    if (persisted.recordingRetentionVersion !== recordingRetentionVersion) {
      for (const [kind, filename] of liveTvFiles) {
        const bytes = authoritativeSource(persisted, kind, filename);
        if (bytes) {
          const document: object = Object(persisted[kind]);
          Object.assign(document, indexLiveTvDocument(kind, bytes));
        }
      }
      persisted.recordingRetentionVersion = recordingRetentionVersion;
      await database.client.query(`UPDATE ${state} SET value=$2 WHERE key=$1`, [liveTvStateKey, JSON.stringify(persisted)]);
      await refreshRecordingRetention(database, retentionKinds);
    }
    await reconcileLiveTvStateFiles(persisted, { dataPath });
    return false;
  }
  const documents: StateDocumentSet = { recordingRetentionVersion };
  for (const [kind, filename] of liveTvFiles) {
    let source: Buffer | undefined;
    try { source = await fs.readFile(path.join(dataPath, 'livetv', filename)); }
    catch (error) {
      const code = failureProperty(error, 'code');
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EISDIR') throw error;
    }
    const imported: LiveTvIndex = source ? indexLiveTvDocument(kind, source) : { rows: [], issue: null };
    documents[kind] = { ...imported, sourceHex: source ? source.toString('hex') : null,
      sourceSha256: source ? createHash('sha256').update(source).digest('hex') : null };
    if (imported.issue) logger?.error?.(new Error(`Could not deserialize Live TV state '${filename}'.`));
  }
  await database.client.query({ text: `INSERT INTO ${state} (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`,
    values: [liveTvStateKey, JSON.stringify(documents)] });
  await refreshRecordingRetention(database, retentionKinds);
  return true;
}
