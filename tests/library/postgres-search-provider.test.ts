import { fixtureValue } from '../helpers/required-fixture.ts';

import type { PostgresQueryArguments } from '../../src/database/postgres-contracts.js';
import { testDouble } from '../helpers/test-double.ts';
import { testFileSystem } from '../storage/plugin-files.ts';
import { attachLibraryNavigation, closeLibraryNavigation } from './navigation-fixture.ts';
import { nativeTextBytes } from '../../src/database/native-text.js';
import '../../src/database/native-text-sql.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { randomUUID } from 'node:crypto';
import { tableDefinition } from '../../src/database/model.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { DomainStore } from '../../src/database/domain-store.js';
import { LibraryService } from '../../src/library/library-service.js';
import { queryPostgresBuiltInSearch, resolvePostgresSearchCollation } from '../../src/library/postgres-search-provider.js';
import { cleanValue } from '../../src/library/records.js';

const parentId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const firstId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const secondId = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

const blank = (table: string) => Object.fromEntries(tableDefinition(table).columns
  .filter(column => !column.generated).map(column => {
    const type = column.clrType.replace('?', '');
    return [column.name, type === 'DateTime' ? '2026-10-01 00:00:00'
      : column.nullable ? null : type === 'bool' ? false
        : column.type === 'TEXT' ? '' : type === 'long' || type === 'uint' ? 0n : 0] as const;
  }));

const person = (Id: string, Name: string) => ({
  ...blank('BaseItems'),
  Id,
  Type: 'MediaBrowser.Controller.Entities.Person',
  Name,
  CleanName: cleanValue(Name),
  SortName: cleanValue(Name),
  PresentationUniqueKey: Id,
  Data: '{}',
});

test('PostgreSQL built-in search filters, scores and caps provider candidates in SQL', async () => {
  const calls: Array<{ text: string; values: Buffer[]; }> = [] as { text: string; values: Buffer[]; }[];
  const database = {
    dialect: 'postgres' as const,
    schemaName: 'search_shape',
    client: { query: async (plan: { text: string; values: Buffer[]; }) => {
      calls.push(plan);
      return { rows: [{ Id: nativeTextBytes(firstId), Score: 100 }, { Id: nativeTextBytes(secondId), Score: 75 }] };
    } },
  };

  const result = await queryPostgresBuiltInSearch(testDouble<NonNullable<Parameters<typeof queryPostgresBuiltInSearch>[0]>>(database), {
    searchterm: '  Néédle  ',
    limit: 2,
    includeitemtypes: ['Movie'],
    mediatypes: ['Video'],
  }, {
    parentId,
    userId: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
    nameAccessTypes: ['Person'],
    visibility: { topParentIds: ['eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'] },
  });

  assert.deepEqual([...result], [
    [firstId.replaceAll('-', ''), 100],
    [secondId.replaceAll('-', ''), 75],
  ]);
  assert.match(calls[0].text, /provider_candidates AS MATERIALIZED/u);
  assert.match(calls[0].text, /"AncestorIds"/u);
  assert.match(calls[0].text, /i\."IsVirtualItem" IS FALSE/u);
  assert.match(calls[0].text, /item\."PrimaryVersionId"/u);
  assert.match(calls[0].text, /ORDER BY "Score" DESC, .*mm_native_guid_lower.* ASC/u);
  assert.equal(calls[0].values.at(-1), 6, 'the provider receives Limit * 3');
  assert.ok(calls[0].values.some((value) => Buffer.isBuffer(value) && value.equals(nativeTextBytes('%needle%'))));
});

test('PostgreSQL built-in search stops before querying for an empty provider limit', async () => {
  let queried = false;
  const database = {
    dialect: 'postgres' as const,
    schemaName: 'search_shape',
    client: { query: async () => { queried = true; return { rows: [] }; } },
  };
  const result = await queryPostgresBuiltInSearch(testDouble<NonNullable<Parameters<typeof queryPostgresBuiltInSearch>[0]>>(database), { searchterm: 'needle', limit: 0 });
  assert.deepEqual([...result], []);
  assert.equal(queried, false);
});

test('PostgreSQL search resolves the closest ICU collation as a quoted plan input', async () => {
  const calls: PostgresQueryArguments[0][] = [];
  const database = {
    dialect: 'postgres' as const,
    schemaName: 'search_shape',
    connectionSession: true, connectionActive: true, inTransaction: false,
    client: { query: async (plan: PostgresQueryArguments[0]) => {
      calls.push(plan);
      if (calls.length === 1) return { rows: [{ Schema: 'pg_catalog', Name: 'da-DK-x-icu', Locale: 'da-DK', Rules: null,
        Encoding: -1, Version: 'fixture-version', ActualVersion: 'fixture-version', Owner: 'fixture-owner' }] };
      if (calls.length === 3) return { rows: [{ Provider: 'i', Deterministic: false, Encoding: -1,
        Collate: null, Ctype: null, Locale: 'da-DK', Rules: null, Version: 'fixture-version',
        ActualVersion: 'fixture-version', Owner: 'fixture-owner' }] };
      return { rows: [] };
    } },
  };
  const collation = await resolvePostgresSearchCollation(testDouble<NonNullable<Parameters<typeof resolvePostgresSearchCollation>[0]>>(database), 'da-DK');
  assert.equal(collation.schema, 'pg_temp');
  assert.match((fixtureValue(calls, "1", "text") as string), /deterministic = false/u);
  assert.deepEqual((fixtureValue(calls, 0, "values", 0) as unknown[]).slice(0, 2), ['da-dk-x-icu', 'da-x-icu']);
  assert.match((fixtureValue(calls, "0", "text") as string), /pg_catalog\.pg_collation/u);
  await collation.release();
  const drop = calls.at(-1);
  assert.ok(typeof drop === 'string');
  assert.match(drop, /^DROP COLLATION IF EXISTS "pg_temp"/u);
});

test('real PostgreSQL applies the request culture before provider-result paging', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const schema = `search_culture_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const database = await PostgresDatabase.open({
    connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
    schema,
    create: true,
  });
  let library: InstanceType<typeof LibraryService>;
  t.after(async () => {
    database.queryHook = null;
    await closeLibraryNavigation(library);
    await database.client.query(`DROP SCHEMA "${schema}" CASCADE`);
    await database.client.query(`DROP SCHEMA "${schema}__mm" CASCADE`);
    await database.close();
  });

  const ringId = '23000000-0000-0000-0000-000000000001';
  const strokeId = '23000000-0000-0000-0000-000000000002';
  await database.insert('BaseItems', person(ringId, '\u00e5 hit'));
  await database.insert('BaseItems', person(strokeId, '\u00f8 hit'));

  const observedErrors: unknown[] = [];
  library = new LibraryService({fileSystem: testFileSystem,
    store: new DomainStore<PostgresDatabase>(database),
    serverId: 'postgres-search-culture',
    configuration: { UICulture: 'da-DK', IsStartupWizardCompleted: true },
    onError: error => observedErrors.push(error),
  });
  await attachLibraryNavigation(library);
  const query = {
    SearchTerm: 'hit',
    IncludeItemTypes: 'Person',
    StartIndex: '0',
    Limit: '1',
    EnableImages: 'false',
  };
  const plans: string[] = [];
  database.queryHook = async <Row extends object>(...args: PostgresQueryArguments) => {
    const result = await database.client.query<Row>(...args);
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
    if (text.includes('search_scores("Id", "Score")')) plans.push(text);
    return result;
  };
  const first = await library.queryItems(query);
  const second = await library.queryItems({ ...query, StartIndex: '1' });
  database.queryHook = null;

  t.diagnostic(inspect({ observedErrors, plans }, { depth: null }));
  assert.deepEqual(first.Items.map(item => item.Id), [strokeId.replaceAll('-', '')],
    'Danish culture orders \u00f8 before \u00e5 before the first page is selected');
  assert.deepEqual(second.Items.map(item => item.Id), [ringId.replaceAll('-', '')]);
  assert.equal(first.TotalRecordCount, 2);
  assert.equal(first.StartIndex, 0);
  assert.equal(second.StartIndex, 1);
  assert.ok(plans.every(plan => /COLLATE /u.test(plan)));
  assert.ok(plans.some(plan => /page AS \(SELECT "Id", __ordinal FROM ordered ORDER BY __ordinal LIMIT \$\d+\)/u.test(plan)));
  assert.ok(plans.some(plan => /page AS \(SELECT "Id", __ordinal FROM ordered(?: WHERE \(SELECT "TotalRecordCount" FROM total\) > \$\d+)? ORDER BY __ordinal LIMIT \$\d+ OFFSET \$\d+\)/u.test(plan)));
});
