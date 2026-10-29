import { requireFixture } from '../helpers/required-fixture.ts';


import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { dependencyOrder, quoteIdentifier, tableDefinition } from '../../src/database/model.js';
import { decodeNativeTextBytes } from '../../src/database/native-text.js';
import { nativeGuid } from '../../src/users/native.js';
import { createTestRuntime } from '../helpers/runtime.ts';
import { expandStatePath } from './fixture-state-path.ts';
import { rebindUserViewsDataPaths, recordedUserViewsStateRoots } from './user-views-projection.ts';

const tables = { baseItems: 'BaseItems', ancestorIds: 'AncestorIds', linkedChildren: 'LinkedChildren',
  itemValues: 'ItemValues', itemValueLinks: 'ItemValuesMap', userData: 'UserData', images: 'BaseItemImageInfos',
  providers: 'BaseItemProviders', lockedFields: 'BaseItemMetadataFields', peoples: 'Peoples',
  peopleLinks: 'PeopleBaseItemMap', mediaStreams: 'MediaStreamInfos', chapters: 'Chapters' };
const domains = { userViews: 'data/root/default', metadata: 'data/metadata', libraries: 'library-content', collections: 'data/data/collections' };
const json = (value: unknown) => JSON.stringify(value, (_key, entry) => typeof entry === 'bigint' ? entry.toString() : entry);
const sha256 = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const stable = <Row>(rows: Row[]) => rows.sort((a, b) => json(a).localeCompare(json(b), 'en'));
async function tree(root: string) {
  const entries: Array<{ path: string; type: string; size?: number; sha256?: string }> = [];
  async function visit(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name), relative = path.relative(root, filename).replaceAll('\\', '/');
      if (entry.isSymbolicLink()) throw new Error('Fixture directory contains a symbolic link.');
      if (entry.isDirectory()) { entries.push({ path: relative, type: 'directory' }); await visit(filename); }
      else entries.push({ path: relative, type: 'file', size: (await stat(filename)).size, sha256: sha256(await readFile(filename)) });
    }
  }
  try { await visit(root); return { exists: true, entries: entries.sort((a, b) => a.path.localeCompare(b.path, 'en')) }; }
  catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return { exists: false, entries: [] }; throw error; }
}
const filesystem = async (root: string) => Object.fromEntries(await Promise.all(Object.entries(domains).map(async ([key, folder]) => [key, await tree(path.join(root, folder))])));
const snapshot = async (db: PostgresDatabase, root: string) => {
  const foreignKeyCheck = (await db.client.query(
    "SELECT conname FROM pg_constraint WHERE connamespace = current_schema()::regnamespace AND contype = 'f' AND NOT convalidated")).rows;
  const baseItems = stable(await db.rows('BaseItems'));
  const rows: Record<string, Record<string, unknown>[]> = {};
  // A PostgreSQL connection serializes its wire protocol; avoid concurrent
  // client.query calls on that same connection while taking a snapshot.
  for (const [key, table] of Object.entries(tables)) if (key !== 'baseItems') rows[key] = stable(await db.rows(table));
  return { database: { baseItems, ...rows, foreignKeyCheck }, filesystem: await filesystem(root) };
};
const available = (port: number) => new Promise<boolean>(resolve => { const server = createServer(); server.once('error', () => resolve(false)); server.listen(port, '127.0.0.1', () => server.close(() => resolve(true))); });

/** Replay complete native media observations with freshly created synthetic accounts. */
export async function recordUserViewsCandidate({ dialect, fixture, contract, connectionString }: {
  dialect: string;
  fixture: typeof import('./fixtures/user-views/input.json');
  contract: Awaited<ReturnType<typeof import('./fixtures/user-views/native-contract.mts').loadUserViewsNativeContract>>;
  connectionString?: string;
}) {
  assert.ok(['postgres'].includes(dialect));
  const recordedStateRoots = recordedUserViewsStateRoots(contract, fixture);
  const root = await mkdtemp(path.join(tmpdir(), 'mm-user-views-'));
  const referenceRoot = recordedStateRoots.referenceRoot, schema = 'user_views_' + randomUUID().replaceAll('-', '').slice(0, 16);
  const nativeStages = contract.native, configuration = contract.configuration;
  type Login = { AccessToken: string; User: { Id: string; Policy: Record<string, unknown>; Configuration: Record<string, unknown> } };
  type Actor = { name: string; userId: string; token?: string; login?: Login };
  const actors: Record<string, Actor> = structuredClone(contract.actors);
  const serverId = 'user-views-' + dialect;
  type Snapshot = Awaited<ReturnType<typeof snapshot>>;
  type Case = (typeof fixture.cases)[number];
  const records: Array<{ name: string; query: string; actor: string; endpoint: string; route: string; response: { status: number; contentType: string | null; bodyText: string; bodyJson?: unknown } }> = [];
  const caseStages: Array<{ name: string; endpoint: string; before: Snapshot; after: Snapshot; savedStamps: Array<{ Id: string; DateLastSaved: string }> }> = [];
  const setup: Array<{ name: string; kind: string; values: NonNullable<Case['configuration'] | Case['policy'] | Case['serverConfiguration']>; status?: number }> = [];
  const errors: Array<{ name: unknown; message: unknown; status: unknown; stack: unknown }> = [], cleanup = {
    runtimeClosed: false, databaseClosed: false, portReleased: false, postgresSchemasRemoved: dialect === 'postgres' ? false : null,
    programDataDirectoryRemoved: false };
  let database: PostgresDatabase | undefined, runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  let before: Snapshot | undefined, port: number | undefined, failure: unknown, failed = false;
  let result: { dialect: string; root: string; referenceRoot: string; recordedStateRoots: typeof recordedStateRoots; serverId?: string;
    before?: Snapshot; records: typeof records; caseStages: typeof caseStages; afterReads?: Snapshot; afterShutdown?: Snapshot;
    runtimeErrors: typeof errors; setup: typeof setup; cleanup: typeof cleanup } | undefined;
  function failedWith(error: unknown) {
    if (!failed) { failed = true; failure = error; }
  }
  try {
    for (const [domain, folder] of Object.entries(domains)) {
      const target = path.join(root, folder);
      const before = nativeStages.before.filesystem[domain];
      if (before.exists) await mkdir(target, { recursive: true });
      for (const entry of before.entries) {
        const targetPath = path.resolve(target, entry.path), relative = path.relative(target, targetPath);
        assert.ok(relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
        if (entry.type === 'directory') await mkdir(targetPath, { recursive: true });
        else throw new Error('The offline native fixture contains no file payloads.');
      }
    }
    database = await PostgresDatabase.open({ connectionString, schema, create: true });
    for (const row of nativeStages.before.database.baseItems) await database.insert('BaseItems', { ...row, ParentId: null, OwnerId: null });
    for (const row of nativeStages.before.database.baseItems) await database.update('BaseItems', { Id: row.Id }, { ParentId: row.ParentId, OwnerId: row.OwnerId });
    const byTable = Object.fromEntries(Object.entries(tables).map(([key, name]) => [name, key] as const));
    for (const table of dependencyOrder().filter(table => table.name !== 'BaseItems' && byTable[table.name])) {
      for (const row of (nativeStages.before.database)[byTable[table.name]]) await database.insert(table.name, row);
    }
    for (const row of await database.rows('BaseItems')) {
      let Path = expandStatePath(row.Path!, referenceRoot, root);
      for (const macro of ['%AppDataPath%', '%MetadataPath%']) Path = expandStatePath(Path, macro, macro);
      const Data = rebindUserViewsDataPaths(row.Data!, row.Type, (value) => expandStatePath(value, referenceRoot, root));
      if (Path !== row.Path || Data !== row.Data) await database.update('BaseItems', { Id: row.Id }, { Path, Data });
    }
    runtime = await createTestRuntime({ database, configuration: { ...configuration, IsStartupWizardCompleted: true, UICulture: 'en-US',
      EnableFolderView: false, EnableGroupingMoviesIntoCollections: false, EnableGroupingShowsIntoCollections: false },
      serverId, serverName: 'User Views Candidate', programDataPath: path.join(root, 'data'),
      onError: error => errors.push({ name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), status: failureProperty(error, 'status') ?? null, stack: failureProperty(error, 'stack') }) });
    for (const actor of Object.values(actors)) {
      const created = await runtime.users.createUser({ Name: actor.name, Password: 'user views synthetic password' });
      const oldId = nativeGuid(created.Id), newId = nativeGuid(actor.userId);
      await runtime.store.transaction(async db => {
        const source = (await db.rows('Users', { where: { Id: oldId } }))[0];
        await db.update('Users', { Id: oldId }, { Username: source.Username + '-relocating', NormalizedUsername: source.NormalizedUsername + '-RELOCATING' });
        await db.insert('Users', { ...source, Id: newId });
        for (const name of ['Permissions', 'Preferences']) for (const row of await db.rows(name, { where: { UserId: oldId } })) {
          const where = Object.fromEntries(tableDefinition(name).primaryKey.map(key => [key, row[key]] as const));
          await db.update(name, where, { UserId: newId });
        }
        await db.delete('Users', { Id: oldId });
      });
      const user = requireFixture(await runtime.users.getUser(newId), 'persisted test user');
      await runtime.users.updatePolicy(newId, { ...user.Policy, IsAdministrator: true });
    }
    // The native core-flow database also has an administrator outside this
    // two-actor matrix. Preserve that invariant with a synthetic account.
    const administrator = await runtime.users.createUser({ Name: 'UserViewsFixtureAdministrator', Password: 'user views synthetic password' });
    const administratorUser = requireFixture(await runtime.users.getUser(administrator.Id), 'persisted test user');
    await runtime.users.updatePolicy(administrator.Id, { ...administratorUser.Policy, IsAdministrator: true });
    const closeStore = runtime.store.close.bind(runtime.store);
    runtime.store.close = async () => { if (result) result.afterShutdown = await snapshot(database!, root); return closeStore(); };
    port = runtime.networkHost.listeners.find(entry => entry.scheme === 'http' && entry.bound)!.port;
    const origin = 'http://127.0.0.1:' + port;
    const request = async (route: string, { method = 'GET', token, body }: { method?: string; token?: unknown; body?: unknown } = {}) => {
      const response = await fetch(origin + route, { method, signal: AbortSignal.timeout(20000),
        headers: { Accept: 'application/json', Authorization: `MediaBrowser Client="UserViewsOracle", Device="Isolated", DeviceId="user-views-candidate-${dialect}", Version="1"${token ? `, Token="${token}"` : ''}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const bodyText = await response.text(); let bodyJson;
      try { bodyJson = JSON.parse(bodyText); } catch { /* Retain exact non-JSON errors. */ }
      return { status: response.status, contentType: response.headers.get('content-type'), bodyText, ...(bodyJson === undefined ? {} : { bodyJson }) };
    };
    for (const actor of Object.values(actors)) {
      const login = await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: actor.name, Pw: 'user views synthetic password' } });
      assert.equal(login.status, 200, login.bodyText); assert.equal(login.bodyJson.User.Id.replaceAll('-', ''), actor.userId.replaceAll('-', ''));
      actor.token = login.bodyJson.AccessToken; actor.login = login.bodyJson;
    }
    const keyCreated = await request('/Auth/Keys?app=UserViewsCandidate', { method: 'POST', token: actors.primary.token });
    assert.equal(keyCreated.status, 200);
    const keys = await request('/Auth/Keys', { token: actors.primary.token }); assert.equal(keys.status, 200);
    const apiKey = keys.bodyJson.Items.find((key: { AppName: string }) => key.AppName === 'UserViewsCandidate')?.AccessToken; assert.ok(apiKey);
    // Detached refreshes may commit between the HTTP request and either of
    // its surrounding row snapshots. Record each stamp in its writer's
    // PostgreSQL transaction so a rolled-back save cannot validate an Etag.
    const stampTable = `${quoteIdentifier(schema)}.view_saved_stamps`;
    const recordStamp = `${quoteIdentifier(schema)}.record_view_saved_stamp`;
    await database.client.query(`CREATE TABLE ${stampTable} ("Id" bytea, "DateLastSaved" bytea,
      PRIMARY KEY ("Id", "DateLastSaved"));
      CREATE FUNCTION ${recordStamp}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        INSERT INTO ${stampTable} VALUES (NEW."Id", NEW."DateLastSaved") ON CONFLICT DO NOTHING;
        RETURN NEW;
      END $$;
      CREATE TRIGGER record_view_saved_stamp AFTER INSERT OR UPDATE OF "DateLastSaved" ON "BaseItems"
      FOR EACH ROW WHEN (NEW."DateLastSaved" IS NOT NULL AND
        NEW."Type" = convert_to('MediaBrowser.Controller.Entities.UserView', 'UTF8'))
      EXECUTE FUNCTION ${recordStamp}()`);
    const observedStamps = async () => (await database!.client.query(`SELECT "Id", "DateLastSaved"
      FROM ${stampTable} ORDER BY "Id", "DateLastSaved"`)).rows.map(row => ({ Id: decodeNativeTextBytes(row.Id),
      DateLastSaved: decodeNativeTextBytes(row.DateLastSaved) }));
    before = await snapshot(database, root);
    for (const testCase of fixture.cases) {
      const actor = actors[testCase.actor ?? 'primary'];
      assert.ok(actor.login, actor.name);
      if (testCase.serverConfiguration) {
        Object.assign(runtime.configuration, testCase.serverConfiguration); runtime.localization.serverCulture = testCase.serverConfiguration.UICulture;
        setup.push({ name: testCase.name, kind: 'equivalent-runtime-configuration', values: testCase.serverConfiguration });
      }
      for (const [suffix, values] of [['Configuration', testCase.configuration], ['Policy', testCase.policy]] as const) {
        if (!values) continue;
        const response = await request(`/Users/${actor.userId}/${suffix}`, { method: 'POST', token: apiKey, body: { ...actor.login.User[suffix], ...values } });
        assert.equal(response.status, 204, testCase.name + ': ' + response.bodyText); setup.push({ name: testCase.name, kind: suffix, status: response.status, values });
      }
      const policy = await request(`/Users/${actor.userId}`, { token: apiKey }); assert.equal(policy.status, 200);
      assert.equal(policy.bodyJson.Policy.IsAdministrator, testCase.policy.IsAdministrator);
      for (const endpoint of ['views', 'legacy']) {
        const route = endpoint === 'views' ? `/UserViews?userId=${actor.userId}&${testCase.query}` : `/Users/${actor.userId}/Views?${testCase.query}`;
        const stageBefore = await snapshot(database, root);
        records.push({ name: testCase.name, query: testCase.query, actor: testCase.actor ?? 'primary', endpoint, route, response: await request(route, { token: actor.token }) });
        caseStages.push({ name: testCase.name, endpoint, before: stageBefore, after: await snapshot(database, root),
          savedStamps: await observedStamps() });
      }
    }
    await runtime.library.userViews.drain();
    result = { dialect, root, referenceRoot, recordedStateRoots, serverId, before, records, caseStages, afterReads: await snapshot(database, root), runtimeErrors: errors, setup, cleanup };
  } catch (error) {
    failedWith(error);
    result ??= { dialect, root, referenceRoot, recordedStateRoots, before, records, caseStages, runtimeErrors: errors, setup, cleanup };
  }
  finally {
    try { if (runtime) await runtime.close(); else await database?.close(); cleanup.runtimeClosed = runtime ? runtime.networkHost.listeners.every(entry => !entry.server.listening) : true; } catch (error) { failedWith(error); }
    if (database) try { await database.rows('BaseItems', { limit: 1 }); } catch (error) {
      if (failureProperty(error, 'message') === 'database is not open' || failureProperty(error, 'message') === 'Client was closed and is not queryable') cleanup.databaseClosed = true;
      else failedWith(error);
    }
    if (port !== undefined) cleanup.portReleased = await available(port);
    if (dialect === 'postgres') {
      const client = new pg.Client({ connectionString });
      try { await client.connect(); for (const name of [schema, schema + '__mm']) await client.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(name)} CASCADE`);
        cleanup.postgresSchemasRemoved = (await client.query('SELECT schema_name FROM information_schema.schemata WHERE schema_name = ANY($1::text[])', [[schema, schema + '__mm']])).rows.length === 0;
      } catch (error) { failedWith(error); } finally { await client.end(); }
    }
    try {
      const absolute = path.resolve(root), relative = path.relative(path.resolve(tmpdir()), absolute);
      assert.ok(relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) && path.basename(absolute).startsWith('mm-user-views-'));
      await rm(absolute, { recursive: true, force: false }); cleanup.programDataDirectoryRemoved = await stat(absolute).then(() => false, error => error.code === 'ENOENT');
    } catch (error) { failedWith(error); }
  }
  if (failed) {
    if (failure !== null && (typeof failure === 'object' || typeof failure === 'function') && Object.isExtensible(failure))
      Object.assign(failure, { candidateEvidence: result });
    throw failure;
  }
  assert.ok(result);
  return result;
}
