
import type { BinaryLike } from 'node:crypto';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';

type StoredRow = Record<string, unknown>;
interface ItemRow extends StoredRow {
  Id: string; ParentId: string | null; OwnerId: string | null; Type: string; Name: string; Path: string | null;
  Data: string | null; DateCreated: string | null; DateLastRefreshed: string | null; DateLastSaved: string | null;
}
type TableRows = { baseItems: ItemRow[]; itemValues: Array<StoredRow & { ItemValueId: string; Type: number; Value: string; CleanValue: string }> } & Record<string, StoredRow[]>;
type Filesystem = Record<string, { exists: boolean; entries: Array<{ path: string; type: string; size?: number; sha256?: string }> }>;
interface State { database: TableRows; filesystem: Filesystem }
interface HttpRecord {
  name: string; query: string; actor: string; endpoint: string; route: string;
  response: { status: number; contentType: string; bodyText: string; bodyJson: {
    Items?: Array<StoredRow & { Id: string; Name: string; Type: string; Path: string; Etag: string; ServerId: string; DateCreated: string }>;
    [key: string]: unknown;
  } };
}
interface StateStages { before: State; preStart: State; afterReads: State; afterShutdown: State; schemaVersion: number; targetKeys: string[] }
interface NativeProjection {
  schemaVersion: number; rows: TableRows;
  states: Array<{ database: Record<string, number[]>; filesystem: Filesystem }>;
  stages: { schemaVersion: { value: number }; targetKeys: { value: string[] } } &
    Record<"preStart" | "before" | "afterReads" | "afterShutdown", { state: number }>;
  caseStages: Array<{ name: string; endpoint: string; before: number; after: number }>;
  http: { origin: string; records: HttpRecord[] };
  configuration: StoredRow & { MetadataPath: string };
  actors: Record<'primary' | 'second', { name: string; userId: string }>; summary: StoredRow;
}

const sha256 = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
export async function loadUserViewsNativeContract() {
  const manifestBytes = await readFile(new URL('./native-manifest.json', import.meta.url));
  assert.equal(sha256(manifestBytes), 'eb92bffdca10b4c77b83676a1776728dbb052ba6ec777d4d747522c36e6f24e5', 'Pinned native source/projection manifest');
  const manifest: typeof import('./native-manifest.json') = JSON.parse(manifestBytes.toString('utf8'));
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.projection.file, 'native-contract.json.gz');
  const bytes = await readFile(new URL('./native-contract.json.gz', import.meta.url));
  assert.equal(bytes.length, manifest.projection.bytes);
  assert.equal(sha256(bytes), manifest.projection.sha256);
  const projection: NativeProjection = JSON.parse(gunzipSync(bytes).toString('utf8'));
  assert.equal(projection.schemaVersion, 1);
  const states: State[] = projection.states.map(state => ({
    database: Object.fromEntries(Object.entries(state.database).map(([table, indexes]) =>
      [table, indexes.map(index => projection.rows[table][index])])) as TableRows,
    filesystem: state.filesystem,
  }));
  const stage = projection.stages;
  const native: StateStages = { schemaVersion: stage.schemaVersion.value, targetKeys: stage.targetKeys.value,
    preStart: states[stage.preStart.state], before: states[stage.before.state], afterReads: states[stage.afterReads.state],
    afterShutdown: states[stage.afterShutdown.state] };
  const nativeCases = projection.caseStages.map(stage => ({ ...stage, before: states[stage.before], after: states[stage.after] }));
  const reconstructed = { 'stages.json': native, 'case-stages.json': nativeCases, 'native-http.json': projection.http,
    'server-configuration.json': projection.configuration, 'actors.json': projection.actors, 'summary.json': projection.summary };
  // Every reconstructed source value is bound to its complete native JSON.
  for (const name of Object.keys(reconstructed) as (keyof typeof reconstructed)[]) {
    assert.equal(sha256(JSON.stringify(reconstructed[name])), manifest.sourceFiles[name].semanticSha256, name);
  }
  return { manifest, native, nativeCases, http: projection.http.records, configuration: projection.configuration,
    actors: projection.actors, summary: projection.summary };
}
