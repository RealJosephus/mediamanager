import { fixtureValue } from '../../tests/helpers/required-fixture.ts';
import { fixtureField } from '../../tests/helpers/required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { assertValidationOutputChild } from '../validation/paths.ts';
import { currentNativeReference } from './current-native-reference.ts';
import { createPrivateFilterOutput } from './filter-reference-output.ts';
import { observeExecutionPhase } from '../validation/execution-diagnostics.ts';
import { identitySideEffectInput, identitySideEffectRoute } from './identity-side-effect-input.ts';

const tables = ['BaseItems', 'AncestorIds', 'LinkedChildren', 'ItemValues', 'ItemValuesMap', 'UserData',
  'MediaStreamInfos', 'Peoples', 'PeopleBaseItemMap', 'BaseItemImageInfos', 'BaseItemProviders', 'BaseItemMetadataFields'];
const json = (value: unknown) => JSON.stringify(value, (_, entry) => typeof entry === 'bigint' ? entry.toString() : entry, 2) + '\n';
const idKey = (value: unknown) => String(value).replaceAll('-', '').toLowerCase();
const digest = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const available = (port: number | undefined) => new Promise<boolean>(resolve => {
  const server = createServer();
  server.once('error', () => resolve(false));
  server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
});

/** All identity observations come from the current native HTTP/SQLite process. */
type IdentityPrecondition = {
  kind: string; discoveryRoot: string; blockedText: string;
  identities: Record<'Shadow' | 'Blocked', { relative: string; row: { Id: string; Name: string; Type: string; Path: string } }>;
};
export async function recordCurrentIdentities(kind: string, mode: string, destination: string, { port, precondition }: { port?: number; precondition?: IdentityPrecondition } = {}) {
  const input = identitySideEffectInput(kind, mode);
  destination = assertValidationOutputChild(path.resolve(destination));
  if (existsSync(destination)) throw new Error('Identity recording requires a new evidence directory.');
  if (!Number.isInteger(port) || port! < 1024 || port! > 65535 || !await available(port)) throw new Error('Identity recording requires an available loopback port.');
  const output = await createPrivateFilterOutput(destination), root = output.root;
  let failure;
  try {
    const current = await currentNativeReference();
    output.addSecret(current.accessToken);
    const referenceRoot = path.join(root, 'reference');
    const databasePath = path.join(referenceRoot, 'data/data/jellyfin.db');
    const metadataRoot = path.join(referenceRoot, 'data/metadata');
    await mkdir(root);
    await observeExecutionPhase('native.copy.instance', () => cp(current.sourceRoot, referenceRoot, { recursive: true, filter: filename => {
      const relative = path.relative(current.sourceRoot, filename).replaceAll('\\', '/');
      return !relative.startsWith('log/') && !/^data\/data\/jellyfin\.db(?:-wal|-shm)?$/u.test(relative);
    } }), { fixture: 'tools/compat/record-current-identities.ts' });
    await observeExecutionPhase('native.copy.database', () => cp(current.sourceDatabase, databasePath,
      { force: false, errorOnExist: true }), { fixture: 'tools/compat/record-current-identities.ts' });
    await mkdir(path.join(referenceRoot, 'log'), { recursive: true });
    await current.prepareClone(referenceRoot, port!);
    if (mode === 'conflicts') {
      assert.ok(precondition); assert.equal(precondition.kind, kind);
      const shadow = precondition.identities.Shadow;
      const blocked = precondition.identities.Blocked;
      for (const [name, identity] of [['Shadow', shadow], ['Blocked', blocked]] satisfies [unknown, unknown][]) {
        assert.equal(fixtureField(identity.row!, "Name"), name);
        assert.equal(fixtureField(identity.row!, "Type"), input.entityType);
        assert.equal(identity.relative, name);
        assert.equal((fixtureValue(identity, "row", "Path") as string).replaceAll('\\', '/'), `%MetadataPath%/${input.metadataDirectory}/${name}`);
      }
      const directory = path.join(metadataRoot, input.metadataDirectory);
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, blocked.relative), precondition.blockedText, { flag: 'wx' });
      const database = new DatabaseSync(databasePath);
      try {
        const movie = database.prepare('SELECT * FROM "BaseItems" WHERE "Id" = ?').get('22222222-2222-2222-2222-222222222222');
        assert.ok(movie);
        const row = { ...movie, Id: shadow.row.Id, Name: 'Shadow Collision Movie', CleanName: 'shadow collision movie',
          SortName: 'shadow collision movie', Path: `Z:\\${kind === 'artist' ? 'Artist' : 'Studio'}Conflict\\shadow.mkv`,
          PresentationUniqueKey: `${kind}-conflict-shadow` };
        const names = Object.keys(row);
        database.prepare(`INSERT INTO "BaseItems" (${names.map(name => `"${name}"`).join(',')}) VALUES (${names.map(() => '?').join(',')})`)
          .run(...Object.values(row));
        assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
      } finally { database.close(); }
      await writeFile(path.join(root, 'precondition.json'), json(precondition), { flag: 'wx' });
    } else assert.equal(precondition, undefined);
    const snapshot = async () => {
      const database = new DatabaseSync(databasePath, { readOnly: true });
      const rows: Record<string, Record<string, import('node:sqlite').SQLOutputValue>[]> = {};
      try {
        database.exec('PRAGMA busy_timeout=5000');
        for (const table of tables) rows[table] = database.prepare(`SELECT * FROM "${table}"`).all().map(row => ({ ...row }))
          .sort((left, right) => json(left).localeCompare(json(right), 'en'));
        assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
      } finally { database.close(); }
      const filesystem: Array<{ path: string; type: string; } & { size?: number; sha256?: ReturnType<typeof digest>; }> = [];
      const visit = async (directory: string) => {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          const filename = path.join(directory, entry.name);
          assert.equal(entry.isSymbolicLink(), false);
          const initialValue = { path: path.relative(metadataRoot, filename).replaceAll('\\', '/'), type: entry.isDirectory() ? 'directory' : 'file' };
          const value: typeof initialValue & { size?: number; sha256?: ReturnType<typeof digest> } = initialValue;
          if (!entry.isDirectory()) {
            assert.equal(mode, 'conflicts');
            assert.equal(value.path, `${input.metadataDirectory}/Blocked`);
            const bytes = await readFile(filename);
            value.size = bytes.length; value.sha256 = digest(bytes);
          }
          filesystem.push(value);
          if (entry.isDirectory()) await visit(filename);
        }
      };
      if (existsSync(metadataRoot)) await visit(metadataRoot);
      return { database: rows, filesystem: filesystem.sort((left, right) => left.path.localeCompare(right.path, 'en')) };
    };
    const origin = `http://127.0.0.1:${port}`;
    const request = async (route: string, method = 'GET') => {
      const response = await fetch(origin + route, { method, signal: AbortSignal.timeout(20000),
        headers: { Accept: 'application/json', Authorization: `MediaBrowser Client="IdentityOracle", Device="Isolated", DeviceId="current-identity-oracle", Version="1", Token="${current.accessToken}"` } });
      const bodyText = await response.text();
      let bodyJson;
      try { bodyJson = bodyText === '' ? null : JSON.parse(bodyText); } catch { /* Preserve non-JSON errors. */ }
      return { status: response.status, contentType: response.headers.get('content-type'), bodyText,
        ...(bodyJson === undefined ? {} : { bodyJson }) };
    };
    const records = [], caseStages: Array<{ name: string; after: { database: Record<string, unknown>; filesystem: { path: string; type: string; }[]; } }> = [], stages = {} as { before?: Awaited<ReturnType<typeof snapshot>>; afterReads?: Awaited<ReturnType<typeof snapshot>>; afterShutdown?: Awaited<ReturnType<typeof snapshot>> };
    let processOutcome: Awaited<ReturnType<typeof instance.stop>>, executionError: { name: unknown; message: unknown; stack: unknown } | undefined;
    const initialInterval = { startedAt: new Date().toISOString() };
    const interval: typeof initialInterval & { finishedAt?: string } = initialInterval;
    const instance = current.start({ referenceRoot, outputRoot: root, label: 'reference', origin });
    try {
      await instance.ready();
      const account = await request('/Users/Me');
      assert.equal(account.status, 200);
      assert.equal(idKey(account.bodyJson.Id), idKey(current.userId));
      stages.before = await snapshot();
      const first = input.fixture.cases[0];
      if ((first.parallelQueries?.length ?? first.parallelRequests ?? 1) > 1) {
        // Initialize the cold MVC binder before racing the actual name lookups.
        const route = identitySideEffectRoute(input, first, 'Limit=1');
        const response = await request(route);
        const after = await snapshot();
        await writeFile(path.join(root, 'binding-warmup.json'), json({ route, response, after }), { flag: 'wx' });
        assert.equal(response.status, 200);
        const movie = input.fixture.items.find(item => item.key === 'movie');
        assert.deepEqual(response.bodyJson.Items.map((item: { Id: string }) => idKey(item.Id)), [idKey(movie!.id)]);
        assert.deepEqual(after, stages.before);
      }
      for (const testCase of input.fixture.cases) {
        const queries = testCase.parallelQueries ?? Array.from({ length: testCase.parallelRequests ?? 1 }, () => testCase.query);
        const responses = await Promise.all(queries.map(async (query, index) => {
          const route = identitySideEffectRoute(input, testCase, query);
          return { name: testCase.name, endpoint: 'items', index, query, route, response: await request(route) };
        }));
        records.push(...responses);
        caseStages.push({ name: testCase.name, after: await snapshot() });
      }
      stages.afterReads = await snapshot();
    } catch (error) { executionError = (error as typeof executionError); }
    finally {
      processOutcome = await instance.stop(async () => (await request('/System/Shutdown', 'POST')).status, () => available(port));
      stages.afterShutdown = await snapshot();
      interval.finishedAt = new Date().toISOString();
    }
    await writeFile(path.join(root, 'native-http.json'), json({ origin, records }), { flag: 'wx' });
    await writeFile(path.join(root, 'stages.json'), json(stages), { flag: 'wx' });
    await writeFile(path.join(root, 'case-stages.json'), json(caseStages), { flag: 'wx' });
    const originalIds = new Set(stages.before?.database.BaseItems.map(row => idKey(row.Id)));
    const createdRows = stages.afterReads?.database.BaseItems.filter(row => !originalIds.has(idKey(row.Id))) ?? [];
    const checks = { correctDelta: createdRows.length === input.expectedCreatedRows,
      nativeIdentityDiscovery: createdRows.every((row) => (row as typeof row & { Type: unknown }).Type === input.entityType && input.names.includes((row as typeof row & { Name: string }).Name)),
      completeResponses: records.length === input.fixture.cases.reduce((total, testCase) => total + (testCase.parallelQueries?.length ?? testCase.parallelRequests ?? 1), 0)
        && records.every(record => record.response.status === 200 && record.response.contentType === 'application/json; charset=utf-8'),
      stopped: processOutcome.cleanShutdown && processOutcome.code === 0 && processOutcome.pidGone && processOutcome.portAvailable };
    const passed = !executionError && Object.values(checks).every(Boolean);
    const summary = { passed, kind, mode, checks, interval, createdRows, process: processOutcome,
      nativeServerId: current.preparation.nativeServerId, actualUserId: current.userId,
      error: executionError ? { name: executionError.name, message: executionError.message, stack: executionError.stack } : null };
    await writeFile(path.join(root, 'summary.json'), json(summary), { flag: 'wx' });
    await current.finish();
    await writeFile(path.join(root, 'provenance.json'), json({ preparation: current.preparation,
      recorder: { filename: fileURLToPath(import.meta.url), sha256: digest(await readFile(fileURLToPath(import.meta.url))) },
      historicalEvidenceReplaced: false, artifacts: [] }), { flag: 'wx' });
    if (!passed) throw new Error(`Native ${kind} ${mode} recording failed: ${json(summary.error ?? checks)}`);
    return { root: destination, summary };
  } catch (error) { failure = error; }
  finally { await output.publishAndClose(); }
  throw output.publicError(failure);
}
