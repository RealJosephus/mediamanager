
import type { BinaryLike } from 'node:crypto';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { nativeUserViewIdentity } from '../../src/library/identity.js';
import { idKey } from '../../src/library/records.js';
import { describeFile } from '../../tools/validation/inventory.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { recordUserViewHttp } from '../../tools/compat/record-user-view-http.ts';
import { createFixtureIdentityProjector, type UserViewSnapshot } from './fixture-identity-projection.ts';
export { filterEvidenceJson as userViewEvidenceJson } from '../../tools/compat/filter-reference-output.ts';

interface Binding { kind: string; actualId: string; fixtureId: string }
interface NativeHttpRecord {
  name: string; endpoint: string; route: string; query: string; scope: string[];
  request?: { method: string; body?: unknown };
  response: { status: number; bodyText: string; contentType: string | null; bodyJson?: unknown };
}
type StageName = 'before' | 'afterReads' | 'afterShutdown';
type Stages = Record<StageName, UserViewSnapshot>;
interface CaseStage { name: string; endpoint: string; before?: UserViewSnapshot; after?: UserViewSnapshot }
interface ScenarioArtifacts {
  'provenance.json': { artifacts: { path: string; sha256: string }[]; preparation: { bindings: Binding[]; nativeServerId: string; actualUserName: string } };
  'summary.json': { passed: boolean; fixtureSha256: string; checks: Record<string, boolean> };
  'stages.json': Stages;
  'native-http.json': { records: NativeHttpRecord[] };
  'private-cleanup.json': { privateInstanceRemoved: boolean };
}
const digest = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
export const scenarioUserViewId = (user: unknown, data: { DisplayParentId: unknown; ViewType: string | null | undefined }) => nativeUserViewIdentity(user, data.DisplayParentId, data.ViewType,
  { programDataPath: 'Z:\\OracleUserViews' }).Id;

/** Rebind only observed instance identities; Library A and all synthetic media stay literal. */
export async function currentUserViewScenario(scenario: string, fixtureBytes: Buffer<ArrayBuffer> | string, { signal, port = 19000 }: { signal?: AbortSignal; port?: number } = {}) {
  signal?.throwIfAborted();
  const root = path.join(validationOutputRoot(), `${scenario}-${randomUUID()}`);
  await recordUserViewHttp(scenario, root, port);
  const load = async <File extends keyof ScenarioArtifacts>(name: File): Promise<ScenarioArtifacts[File]> => JSON.parse(await readFile(path.join(root, name), 'utf8'));
  const provenance = await load('provenance.json');
  for (const artifact of provenance.artifacts) {
    assert.equal(path.basename(artifact.path), artifact.path);
    const actual = await describeFile(path.join(root, artifact.path));
    assert.equal(actual.sha256, artifact.sha256);
  }
  const cleanup = await load('private-cleanup.json');
  assert.equal(cleanup.privateInstanceRemoved, true);
  const summary = await load('summary.json');
  assert.equal(summary.passed, true);
  assert.equal(summary.fixtureSha256, digest(fixtureBytes));
  assert.ok(Object.values(summary.checks).every(Boolean));
  const fixture: { rootId: string; items: { key: string; id: string }[] } = JSON.parse(typeof fixtureBytes === 'string' ? fixtureBytes : Buffer.from(fixtureBytes).toString('utf8'));
  const bindings = provenance.preparation.bindings;
  assert.deepEqual(bindings.map((binding) => binding.kind), ['user', 'AggregateFolder', 'UserRootFolder']);
  assert.equal(new Set(bindings.map((binding) => idKey(binding.actualId))).size, 3);
  const ids = new Map<string, string>(bindings.map((binding) => [idKey(binding.actualId), binding.fixtureId] as const));
  const stages = await load('stages.json');
  const user = bindings.find((binding) => binding.kind === 'user')!;
  for (const row of stages.afterReads.database.baseItems) {
    if (row.Type !== 'MediaBrowser.Controller.Entities.UserView') continue;
    const data = JSON.parse(row.Data ?? '{}');
    if (!data.UserId) continue;
    assert.equal(idKey(data.UserId), idKey(user.actualId));
    assert.equal(idKey(row.Id), idKey(scenarioUserViewId(user.actualId, data)));
    ids.set(idKey(row.Id), idKey(scenarioUserViewId(user.fixtureId, data)));
  }
  const project = createFixtureIdentityProjector({ identities: ids, viewRows: stages.afterReads.database.baseItems });
  const originalHttp = await load('native-http.json');
  const http = { ...originalHttp, records: originalHttp.records.map((record) => ({ ...record,
    ...(record.request ? { request: project.request(record.request, record.route) } : {}),
    response: { ...record.response, ...(Object.hasOwn(record.response, 'bodyJson')
      ? { bodyJson: project.body(record.response.bodyJson) } : {}) },
  })) };
  // A projected parsed body and its text remain one HTTP observation.
  for (const record of http.records) {
    if (record.response.status === 401 && typeof record.response.bodyJson === 'string') {
      assert.equal(typeof provenance.preparation.actualUserName, 'string');
      record.response.bodyJson = record.response.bodyJson.replaceAll(provenance.preparation.actualUserName, 'CoreFlowAdmin');
    }
    if (record.response.bodyText !== '' && record.response.bodyJson !== undefined) record.response.bodyText = JSON.stringify(record.response.bodyJson);
  }
  const projectedStages = Object.fromEntries(Object.entries(stages).map(([name, value]) => [name,
    ['before', 'afterReads', 'afterShutdown'].includes(name) ? project.snapshot(value) : value] as const)) as Stages;
  const readCaseStages = async () => {
    const bytes = await readFile(path.join(root, 'case-stages.json'));
    assert.equal(digest(bytes), provenance.artifacts.find((artifact) => artifact.path === 'case-stages.json')?.sha256);
    return (JSON.parse(bytes.toString('utf8')) as CaseStage[]).map((stage) => ({ ...stage,
      ...(stage.before ? { before: project.snapshot(stage.before) } : {}),
      ...(stage.after ? { after: project.snapshot(stage.after) } : {}),
    }));
  };
  const result = { root, http, stages: projectedStages, readCaseStages, summary,
    nativeServerId: provenance.preparation.nativeServerId };
  const inputRoot = fixture.items.find(item => item.key === 'libraryA')!;
  assert.equal(fixture.rootId, inputRoot.id);
  assert.equal(result.stages.before.database.baseItems.some((row) => idKey(row.Id) === idKey(inputRoot.id)), true);
  await writeFile(path.join(root, 'identity-projection.json'), JSON.stringify({ bindings,
    generatedViews: [...ids].slice(3), queryRoot: fixture.rootId, fixtureSha256: summary.fixtureSha256 }, null, 2) + '\n', { flag: 'wx' });
  return result;
}

export function candidateCasesFromTrackedInput<Case extends { name: string; expectedStatus?: number }>(fixture: { cases: readonly Case[] }) {
  return fixture.cases.map((testCase) => ({ ...testCase, expectedStatus: testCase.expectedStatus ?? 200 }));
}
