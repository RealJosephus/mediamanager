import { randomUUID } from 'node:crypto';
import { md5Guid } from '../core/identity.js';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
import { quoteIdentifier as q } from '../database/model.js';
import { decodeNativeTextBytes, nativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { nativePersonIdentity } from '../library/identity.js';
import { dateTicks, idKey } from '../library/records.js';
import { nativeDate } from '../users/native.js';
import { ScheduledTaskWorker } from './refresh-library-task.js';
import type { DomainStore } from '../database/domain-store.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresRow } from '../database/postgres-contracts.js';
import type { ScheduledTaskOperation, ScheduledTaskWorkerOptions } from './refresh-library-task.js';

const personType = nativeTextBytes('MediaBrowser.Controller.Entities.Person');

type PeopleTaskStore = Pick<DomainStore<PostgresDatabase>, 'transaction' | 'runBackgroundSession' | 'runDetached'>;
interface PersonRecord { Id: string; DateLastRefreshed?: string | Date | null }
interface PersonRefreshOptions {
  signal: AbortSignal;
  IsAutomated: false;
  MetadataRefreshMode?: 'ValidationOnly' | 'FullRefresh';
  ImageRefreshMode?: 'ValidationOnly' | 'FullRefresh';
}
interface RefreshPeopleServices<Person extends PersonRecord> {
  store: PeopleTaskStore;
  library: {
    options: Parameters<typeof nativePersonIdentity>[1];
    getOrCreatePerson(name: string): Person | PromiseLike<Person>;
    deleteQueryItemsUnsafeFast(query: { includeitemtypes: string[]; islocked: boolean },
      options: { deleteSourceFiles: boolean; itemIdsPlan: { text: string; values: unknown[] } }): unknown;
  };
  lifecycle: { isScanRunning: boolean };
  metadataScanner: {
    refreshLiveItem(item: Person, options: PersonRefreshOptions): unknown;
    refreshItem(itemId: string, options: PersonRefreshOptions): unknown;
  };
  logger?: { error?(error: unknown, detail: string): unknown };
  clock: NonNullable<ScheduledTaskWorkerOptions['clock']>;
}
type RefreshPeopleTaskOptions<Person extends PersonRecord> = Omit<ScheduledTaskWorkerOptions, 'store'> & Omit<RefreshPeopleServices<Person>, 'clock'>;

async function reconcileCredits(store: PeopleTaskStore, names: string, signal: AbortSignal) {
  return store.transaction(async db => {
    const people = q(db.schemaName) + '."Peoples"', credits = q(db.schemaName) + '."PeopleBaseItemMap"';
    const ranked = `SELECT "Id", first_value("Id") OVER (PARTITION BY "Name", "PersonType" ORDER BY "Id") AS keeper FROM ${people}`;
    // Preserve every distinct role, including when both people already share a credit.
    await db.client.query({ text: `INSERT INTO ${credits} ("ItemId", "PeopleId", "Role", "ListOrder", "SortOrder")
      SELECT c."ItemId", p.keeper, c."Role", c."ListOrder", c."SortOrder" FROM ${credits} c
      JOIN (${ranked}) p ON p."Id" = c."PeopleId" WHERE p."Id" <> p.keeper
      ORDER BY p."Id" ON CONFLICT ("ItemId", "PeopleId", "Role") DO NOTHING`, signal });
    await db.client.query({ text: `DELETE FROM ${people} WHERE "Id" IN (SELECT "Id" FROM (${ranked}) p WHERE "Id" <> keeper)`, signal });
    await db.client.query({ text: `DELETE FROM ${people} p WHERE NOT EXISTS (SELECT 1 FROM ${credits} c WHERE c."PeopleId" = p."Id")`, signal });
    await db.client.query({ text: `CREATE TEMP TABLE ${names} AS SELECT DISTINCT "Name" FROM ${people}`, signal });
  }, { signal });
}

async function refreshPeople<Person extends PersonRecord>({ store, library, lifecycle, metadataScanner, logger, clock }: RefreshPeopleServices<Person>,
  { signal, reportProgress }: ScheduledTaskOperation) {
  if (lifecycle.isScanRunning) return;
  await store.runBackgroundSession('refresh-people', async db => {
    const suffix = randomUUID().replaceAll('-', '');
    const [names, initial, live, candidates] = ['names', 'initial', 'live', 'candidates'].map(name => q(`mm_people_${name}_${suffix}`));
    const items = `${q(db.schemaName)}."BaseItems"`, images = `${q(db.schemaName)}."BaseItemImageInfos"`;
    const run = <Row extends object = PostgresRow>(text: string, values: unknown[] = []) => db.client.query<Row>({ text, values, signal });
    const attempt = async (label: string, action: () => unknown) => {
      signal.throwIfAborted();
      try { await store.runDetached(action); }
      catch (error) {
        if (signal.aborted || failureProperty(error, 'name') === 'AbortError') throw error;
        logger?.error?.(error, 'Error refreshing person ' + label);
      }
    };
    const eachPage = async <Row extends object>(table: string, column: Extract<keyof Row, string>,
      visit: (rows: readonly Row[], index: number, total: number) => unknown) => {
      const key = q(column);
      await run(`CREATE UNIQUE INDEX ON ${table} (${key})`);
      const [{ count }] = (await run<{ count: bigint }>(`SELECT count(*) FROM ${table}`)).rows;
      for (let after: unknown = null, index = 0; ;) {
        const { rows } = after === null
          ? await run<Row>(`SELECT * FROM ${table} ORDER BY ${key} LIMIT 128`)
          : await run<Row>(`SELECT * FROM ${table} WHERE ${key}>$1 ORDER BY ${key} LIMIT 128`, [after]);
        if (!rows.length) return;
        await visit(rows, index, Number(count));
        index += rows.length;
        after = rows[rows.length - 1][column];
      }
    };
    await withCleanup(async () => {
      await reconcileCredits(store, names, signal);
      reportProgress(33);
      await run(`CREATE TEMP TABLE ${initial} AS SELECT "Id" FROM ${items} WHERE "Type"=$1`, [personType]);
      await run(`CREATE TEMP TABLE ${live} (id text PRIMARY KEY)`);
      await eachPage<{ Name: Buffer }>(names, 'Name', async (rows, offset, total) => {
        const entries = rows.map(row => decodeNativeTextBytes(row.Name));
        await run(`INSERT INTO ${live} SELECT unnest($1::text[]) ON CONFLICT DO NOTHING`,
          [entries.map(name => idKey(nativePersonIdentity(name, library.options).Id))]);
        for (const [index, name] of entries.entries()) {
          await attempt(name, async () => {
            const item = await library.getOrCreatePerson(name);
            if (!dateTicks(item.DateLastRefreshed)) await metadataScanner.refreshLiveItem(item, { signal, IsAutomated: false });
          });
          reportProgress(33 + 33 * (offset + index + 1) / total);
        }
      });
      const absent = `SELECT "Id" FROM ${initial} WHERE NOT EXISTS (SELECT 1 FROM ${live} WHERE id=${nativeTextSql(db.schemaName).guidKey('"Id"')})`;
      signal.throwIfAborted();
      if ((await run<{ present: boolean }>(`SELECT EXISTS(${absent}) AS present`)).rows[0].present) {
        await library.deleteQueryItemsUnsafeFast({ includeitemtypes: ['Person'], islocked: false }, {
          deleteSourceFiles: true, itemIdsPlan: { text: absent, values: [] },
        });
      }
      reportProgress(66);
      const cutoff = nativeDate(new Date(Number(clock().valueOf()) - 30 * 86_400_000));
      // Freeze the set before refreshes change its selection predicate.
      await run(`CREATE TEMP TABLE ${candidates} AS SELECT p."Id", COALESCE(octet_length(p."Overview"), 0)>0 AS overview,
        image.present FROM ${items} p CROSS JOIN LATERAL (SELECT EXISTS (
          SELECT 1 FROM ${images} i WHERE i."ItemId"=p."Id" AND i."ImageType"=0) AS present) image
        WHERE p."Type"=$1 AND (p."DateLastRefreshed" IS NULL OR p."DateLastRefreshed"<$2)
          AND (NOT image.present OR COALESCE(octet_length(p."Overview"), 0)=0)`, [personType, nativeTextBytes(cutoff)]);
      await eachPage<{ Id: Buffer; overview: boolean; present: boolean }>(candidates, 'Id', async (rows, offset, total) => {
        for (const [index, row] of rows.entries()) {
          const id = decodeNativeTextBytes(row.Id);
          await attempt(id, () => metadataScanner.refreshItem(id, { signal, IsAutomated: false,
            MetadataRefreshMode: row.overview ? 'ValidationOnly' : 'FullRefresh', ImageRefreshMode: row.present ? 'ValidationOnly' : 'FullRefresh' }));
          reportProgress(66 + 34 * (offset + index + 1) / total);
        }
      });
      reportProgress(100);
    }, [async () => {
      try { await db.client.query(`DROP TABLE IF EXISTS ${names},${initial},${live},${candidates}`); }
      catch (error) { db.discardConnection(error); throw error; }
    }], 'Refresh People cleanup failed.');
  }, { signal });
}

export class RefreshPeopleTaskWorker<Person extends PersonRecord> extends ScheduledTaskWorker {
  constructor({ store, library, lifecycle, metadataScanner, logger, clock = () => new Date(), ...options }: RefreshPeopleTaskOptions<Person>) {
    super({ ...options, clock,
      definition: {
        id: md5Guid('Emby.Server.Implementations.ScheduledTasks.Tasks.PeopleValidationTask'), key: 'RefreshPeople',
        configurable: true, categoryKey: 'TasksLibraryCategory', category: 'Library',
        nameKey: 'TaskRefreshPeople', name: 'Refresh People', descriptionKey: 'TaskRefreshPeopleDescription',
        description: 'Updates metadata for actors and directors in your media library.',
        defaultTriggers: [{ Type: 'IntervalTrigger', IntervalTicks: 6_048_000_000_000n }],
      },
      run: operation => refreshPeople({ store, library, lifecycle, metadataScanner, logger, clock }, operation),
    });
  }
}
