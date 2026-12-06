import { randomUUID } from 'node:crypto';
import { quoteIdentifier as q, tableDefinition } from '../database/model.js';
import { decodeValue } from '../database/values.js';
import { nativeTextBytes, decodeNativeTextBytes } from '../database/native-text.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { StorageError } from '../storage/errors.js';
import { postgresUserDataKeyMap } from '../sessions/user-data.js';
import { idKey, VIDEO_TYPES } from './records.js';
import { nativePathKey } from './native-path.js';
import { isFileProtocol } from './owned-items.js';
import { createNativeItemCohort } from './native-item-cohort.js';
import { metadataChildSequence } from './metadata-child-sequence.js';
import { buildPostgresValidationChildrenQuery, loadPostgresRowsByIds } from './postgres-library-query.js';
import { failureProperty } from '../core/operation-failure.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresRow } from '../database/postgres-contracts.js';
import type { reattachUserData, MetadataStore } from '../metadata/persistence.js';
import type { MetadataChildrenLibrary } from './metadata-children.js';
import type { CohortLinkStore, NativeItemCohort } from './native-item-cohort.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';

type Work<Result> = Result | PromiseLike<Result>;
type Ordinal = bigint | string | number;
type OptionalPath = string | null | undefined;
type SourceRow = PostgresRow & { Id: Uint8Array; Ordinal: Ordinal };
type SlotRow = { SlotKey: string; Ordinal: Ordinal };
type DeferredRow = SlotRow & { PrimarySlot: string };
type PathField = 'AdditionalParts' | 'LocalAlternateVersions';
type ValidationItem = NativeItemEntity & Partial<Record<PathField, readonly OptionalPath[] | null>> & {
  LinkedAlternateVersions?: readonly ({ ItemId?: string | null } | null)[] | null;
};
type ValidationClaim = { Id: string; identityPath: OptionalPath; nativeType: string };
interface ValidationScopeOptions {
  session: PostgresDatabase;
  store: MetadataStore;
  library: Pick<MetadataChildrenLibrary, 'load'> & {
    itemCreation?: { getCachedItemById?(id: string): NativeItemEntity | null | undefined };
  };
  linkedChildren: CohortLinkStore;
  parent: NativeItemEntity;
}

const encode = (value: unknown) => value == null ? null : nativeTextBytes(value);
const pathKey = (value: OptionalPath) => value ? encode(ordinalIgnoreCaseKey(value)) : null;
const type = (item: NativeItemEntity) => item.NativeType?.split('.').at(-1);

async function releaseResources(failed: boolean, failure: unknown, operations: readonly (() => unknown)[]) {
  const errors: unknown[] = [];
  for (const operation of operations) {
    try { await operation(); } catch (error) { errors.push(error); }
  }
  if (errors.length) {
    const message = failureProperty(failure, 'message');
    const error = new AggregateError(failed ? [failure, ...errors] : errors,
      message == null ? 'Folder validation ownership cleanup failed.' : `${message}`, failed ? { cause: failure } : undefined);
    if (failed) for (const key of ['code', 'status', 'statusCode']) {
      const value = failureProperty(failure, key);
      if (value !== undefined) Object.assign(error, { [key]: value });
    }
    throw error;
  }
}

/** One directory's initial repository membership and reconciliation sets stay
 * in SQL. Only the resolver's own input and the native CreateItems batch are
 * retained by the caller; typed repository reads never exceed 128 children. */
class FolderValidationScope {
  declare readonly session: PostgresDatabase;
  declare readonly store: MetadataStore;
  declare readonly library: ValidationScopeOptions['library'];
  declare readonly linkedChildren: CohortLinkStore;
  declare readonly parent: NativeItemEntity;
  declare readonly cohort: NativeItemCohort;
  readonly tables: Readonly<Record<string, string>>;
  alternatesReady: Promise<unknown> | null;
  reattachReady: Promise<unknown> | null;

  constructor({ session, store, library, linkedChildren, parent }: ValidationScopeOptions, cohort: NativeItemCohort) {
    Object.assign(this, { session, store, library, linkedChildren, parent, cohort });
    this.alternatesReady = null;
    this.reattachReady = null;
    const suffix = randomUUID().replaceAll('-', '');
    this.tables = Object.fromEntries(['source', 'current', 'paths', 'claims', 'valid', 'alternates',
      'removed', 'deferred', 'keys', 'matches'].map(name => [name, q('mm_folder_' + name + '_' + suffix)]));
  }

  query<Row extends PostgresRow = PostgresRow>(text: string, values: readonly unknown[] = []) {
    return this.session.client.query<Row>(text, [...values]);
  }

  async capture() {
    const t = this.tables, source = buildPostgresValidationChildrenQuery(this.session, this.parent.Id);
    await this.query(`CREATE TEMP TABLE ${t.source} AS ${source.text}`, source.values);
    await this.query(`CREATE UNIQUE INDEX ON ${t.source}("Ordinal");
      CREATE TEMP TABLE ${t.current}("Key" text PRIMARY KEY,"Ordinal" bigint UNIQUE,"SlotKey" uuid NOT NULL,
        "PathKey" bytea,"IdentityPathKey" bytea,"Type" bytea,"Deletable" boolean,"Active" boolean DEFAULT TRUE);
      CREATE TEMP TABLE ${t.paths}("PathKey" bytea PRIMARY KEY,"Key" text NOT NULL);
      CREATE TEMP TABLE ${t.claims}("Key" text PRIMARY KEY,"IdentityPathKey" bytea,"Type" bytea);
      CREATE TEMP TABLE ${t.valid}("Key" text PRIMARY KEY,"Ordinal" bigint NOT NULL UNIQUE,"SlotKey" uuid NOT NULL,
        "AccessibleOrdinal" bigint UNIQUE,"AccessibleSlot" uuid,"Video" boolean NOT NULL);
      CREATE TEMP TABLE ${t.removed}("Key" text PRIMARY KEY,"Ordinal" bigserial UNIQUE,"SlotKey" uuid NOT NULL);
      CREATE TEMP TABLE ${t.deferred}("Ordinal" bigserial PRIMARY KEY,"SlotKey" uuid,"PrimarySlot" uuid)`);
    // Validate the parent independently of child presence, including an empty
    // directory. No request cancellation is observed until capture completes.
    const parentState = await this.library.load(this.session, null, { includeUserData: false,
      baseRows: await loadPostgresRowsByIds(this.session, [this.parent.Id]) });
    let parentFailure: unknown, parentFailed = false;
    try {
      const persisted = parentState.byId.get(idKey(this.parent.Id));
      if (!persisted?.IsFolder || type(persisted) !== type(this.parent)) {
        throw Object.assign(new Error('Folder not found.'), { status: 404, statusCode: 404 });
      }
    } catch (error) { parentFailure = error; parentFailed = true; throw error; }
    finally { await releaseResources(parentFailed, parentFailure, [() => parentState.dispose({ session: this.session })]); }
    const columns = tableDefinition('BaseItems').columns;
    for (let after = 0n; ;) {
      const rows = (await this.query<SourceRow>(`SELECT * FROM ${t.source} WHERE "Ordinal">$1 ORDER BY "Ordinal" LIMIT 128`, [after])).rows;
      if (!rows.length) break;
      const baseRows = rows.map(row => Object.fromEntries(columns.map(column =>
        [column.name, decodeValue(column, row[column.name], 'postgres')])));
      const state = await this.library.load(this.session, null, { includeUserData: false, baseRows });
      let failure: unknown, failed = false;
      try {
        const page: { item: NativeItemEntity; ordinal: Ordinal }[] = [];
        for (const row of rows) {
          const item = state.byId.get(idKey(decodeNativeTextBytes(row.Id)));
          if (item) page.push({ item, ordinal: row.Ordinal });
        }
        if (page.length) {
          const slots = await this.cohort.captureSlots(page.map(row => row.item));
          await this.query(`INSERT INTO ${t.current}("Key","Ordinal","SlotKey","PathKey","IdentityPathKey","Type","Deletable")
            SELECT key,ordinal,slot,path,identity_path,type,deletable
            FROM unnest($1::text[],$2::bigint[],$3::uuid[],$4::bytea[],$5::bytea[],$6::bytea[],$7::boolean[])
              AS captured(key,ordinal,slot,path,identity_path,type,deletable)
            ORDER BY ordinal ON CONFLICT("Key") DO NOTHING`, [
            page.map(({ item }) => idKey(item.Id)), page.map(({ ordinal }) => ordinal), slots,
            page.map(({ item }) => pathKey(item.Path)), page.map(({ item }) => encode(nativePathKey(item.Path))),
            page.map(({ item }) => encode(item.NativeType)),
            page.map(({ item }) => isFileProtocol(item) && item.CanDelete !== false && !item.IsRoot),
          ]);
        }
      } catch (error) { failure = error; failed = true; throw error; }
      finally { await releaseResources(failed, failure, [() => state.dispose({ session: this.session })]); }
      after = BigInt(rows[rows.length - 1].Ordinal);
    }
    // TryAdd keeps the first original path occupant. Removing it must never
    // make a later same-path sibling become a replacement candidate.
    await this.query(`INSERT INTO ${t.paths} SELECT DISTINCT ON ("PathKey") "PathKey","Key" FROM ${t.current}
      WHERE "PathKey" IS NOT NULL ORDER BY "PathKey","Ordinal"`);
    await this.query(`DROP TABLE ${t.source}`);
  }

  async checkClaims(claims: readonly ValidationClaim[], deletionSafe: boolean, resolvedItems: ReadonlyMap<string, ValidationItem>) {
    const t = this.tables;
    for (let offset = 0; offset < claims.length; offset += 128) {
      const page = claims.slice(offset, offset + 128);
      await this.query(`INSERT INTO ${t.claims} SELECT DISTINCT ON (key) key,path,type FROM
        unnest($1::text[],$2::bytea[],$3::bytea[]) WITH ORDINALITY claim(key,path,type,position) ORDER BY key,position DESC
        ON CONFLICT("Key") DO UPDATE SET "IdentityPathKey"=EXCLUDED."IdentityPathKey","Type"=EXCLUDED."Type"`,
      [page.map(claim => idKey(claim.Id)), page.map(claim => encode(nativePathKey(claim.identityPath))),
        page.map(claim => encode(claim.nativeType))]);
    }
    if ((await this.query<{ invalid: boolean }>(`SELECT EXISTS(SELECT 1 FROM ${t.current} current JOIN ${t.claims} claim USING("Key")
      WHERE current."Type" IS DISTINCT FROM claim."Type" OR current."IdentityPathKey" IS NULL
        OR current."IdentityPathKey" IS DISTINCT FROM claim."IdentityPathKey") AS invalid`)).rows[0].invalid) {
      throw new StorageError('not-supported', 'Changing an existing folder child requires structural reconciliation.');
    }
    if (!deletionSafe && (await this.query<{ unsafe: boolean }>(`SELECT EXISTS(SELECT 1 FROM ${t.current} current
      WHERE "Active" AND "Deletable" AND NOT EXISTS(SELECT 1 FROM ${t.claims} claim WHERE claim."Key"=current."Key")) AS unsafe`)).rows[0].unsafe) {
      throw new StorageError('not-supported', 'Removing folder children requires a strong complete directory snapshot.');
    }
    if (!deletionSafe) for (const claim of claims) {
      const resolved = resolvedItems.get(idKey(claim.Id));
      if (!resolved || !VIDEO_TYPES.has(resolved.Type)) continue;
      await this.withCurrent(claim.Id, current => {
        if (!current || !VIDEO_TYPES.has(current.Type)) return;
        for (const field of ['AdditionalParts', 'LocalAlternateVersions'] as const) {
          const observed = new Set((resolved[field] ?? []).map(identityPath => nativePathKey(identityPath) ?? identityPath));
          if ((current[field] ?? []).some(identityPath => !observed.has(nativePathKey(identityPath) ?? identityPath))) {
            throw new StorageError('not-supported', 'Removing an owned video declaration requires a strong complete directory snapshot.');
          }
        }
      });
    }
  }

  async excludeUnobservedPaths(paths: readonly string[]) {
    for (let offset = 0; offset < paths.length; offset += 128) {
      const keys = paths.slice(offset, offset + 128).map(nativePathKey);
      const prefixes = keys.map(key => {
        if (key === null) throw new TypeError("Cannot read properties of null (reading 'startsWith')");
        const separator = key.startsWith('windows\0') ? '\\' : '/';
        return key.endsWith(separator) ? key : key + separator;
      });
      // Collapsed items can be repository siblings even when their source
      // paths are nested inside the unreadable directory.
      await this.query(`UPDATE ${this.tables.current} current SET "Active"=FALSE WHERE EXISTS (
        SELECT 1 FROM unnest($1::bytea[], $2::bytea[]) AS skipped(path, prefix)
        WHERE current."IdentityPathKey"=skipped.path OR position(skipped.prefix IN current."IdentityPathKey")=1)`,
      [keys.map(encode), prefixes.map(encode)]);
    }
  }

  async withCurrent<Result>(id: string, operation: (item: ValidationItem | null) => Work<Result>): Promise<Result> {
    const row = (await this.query<Pick<SlotRow, 'SlotKey'>>(`SELECT "SlotKey" FROM ${this.tables.current} WHERE "Key"=$1 AND "Active"`, [idKey(id)])).rows[0];
    return row ? this.cohort.withSlot(row.SlotKey, operation) : operation(null);
  }

  async withPath<Result>(identityPath: OptionalPath, operation: (item: ValidationItem | null) => Work<Result>): Promise<Result> {
    const row = (await this.query<Pick<SlotRow, 'SlotKey'>>(`SELECT current."SlotKey" FROM ${this.tables.paths} path
      JOIN ${this.tables.current} current USING("Key") WHERE path."PathKey"=$1 AND current."Active"`, [pathKey(identityPath)])).rows[0];
    return row ? this.cohort.withSlot(row.SlotKey, operation) : operation(null);
  }

  async forget(item: NativeItemEntity) {
    await this.query(`UPDATE ${this.tables.current} SET "Active"=FALSE WHERE "Key"=$1`, [idKey(item.Id)]);
    await this.query(`DELETE FROM ${this.tables.paths} WHERE "Key"=$1`, [idKey(item.Id)]);
  }

  async valid(item: NativeItemEntity | null, ordinal: Ordinal, accessible: boolean) {
    const slot = await this.cohort.captureSlot(item);
    if (item === null) throw new TypeError("Cannot read properties of null (reading 'Id')");
    await this.query(`INSERT INTO ${this.tables.valid} VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT("Key") DO UPDATE SET
      "SlotKey"=EXCLUDED."SlotKey","AccessibleOrdinal"=COALESCE(${this.tables.valid}."AccessibleOrdinal",EXCLUDED."AccessibleOrdinal"),
      "AccessibleSlot"=COALESCE(EXCLUDED."AccessibleSlot",${this.tables.valid}."AccessibleSlot"),"Video"=EXCLUDED."Video"`,
    [idKey(item.Id), ordinal, slot, accessible ? ordinal : null, accessible ? slot : null, VIDEO_TYPES.has(item.Type)]);
  }

  async removed(item: NativeItemEntity) {
    await this.query(`INSERT INTO ${this.tables.removed}("Key","SlotKey") VALUES($1,$2)
      ON CONFLICT("Key") DO UPDATE SET "SlotKey"=EXCLUDED."SlotKey"`, [idKey(item.Id), await this.cohort.captureSlot(item)]);
  }

  async defer(item: NativeItemEntity, primarySlot: string) {
    await this.query(`INSERT INTO ${this.tables.deferred}("SlotKey","PrimarySlot") VALUES($1,$2)`,
      [await this.cohort.captureSlot(item), primarySlot]);
    await this.removed(item);
  }

  async each<Row extends SlotRow = SlotRow>(source: string, operation: (item: ValidationItem, row: Row) => unknown) {
    for (let after = 0n; ;) {
      const rows = (await this.query<Row>(`SELECT * FROM (${source}) selection WHERE "Ordinal">$1 ORDER BY "Ordinal" LIMIT 128`, [after])).rows;
      if (!rows.length) return;
      for (const row of rows) await this.cohort.withSlot(row.SlotKey, item => operation(item, row));
      after = BigInt(rows[rows.length - 1].Ordinal);
    }
  }

  async eachPage(source: string, operation: (items: readonly NativeItemEntity[]) => unknown) {
    const view = await this.cohort.view({ session: this.session, plan: {
      text: `SELECT "Ordinal","SlotKey" FROM (${source}) selection ORDER BY "Ordinal"`, values: [] } });
    let failure: unknown, failed = false;
    try {
      for (let after = 0n; ;) {
        const page = await view.page({ after, limit: 128 });
        let pageFailure: unknown, pageFailed = false;
        try {
          if (!page.entries.length) break;
          await operation(page.entries.map(entry => entry.item));
          after = page.entries[page.entries.length - 1].Ordinal;
        } catch (error) { pageFailure = error; pageFailed = true; throw error; }
        finally { await releaseResources(pageFailed, pageFailure, [() => page.release()]); }
      }
    } catch (error) { failure = error; failed = true; throw error; }
    finally { await releaseResources(failed, failure, [() => view.release()]); }
  }

  removalPlan() {
    return `SELECT current.* FROM ${this.tables.current} current WHERE "Active"
      AND NOT EXISTS(SELECT 1 FROM ${this.tables.valid} valid WHERE valid."Key"=current."Key")`;
  }

  eachRemoval(operation: (item: ValidationItem, row: SlotRow) => unknown) { return this.each(this.removalPlan(), operation); }
  eachDeferred(operation: (item: ValidationItem, primary: ValidationItem) => unknown) {
    return this.each<DeferredRow>(`SELECT * FROM ${this.tables.deferred}`, (item, row) => this.cohort.withSlot(row.PrimarySlot, primary => operation(item, primary)));
  }
  eachDemotion(operation: (item: ValidationItem, row: SlotRow) => unknown) {
    return this.each(`SELECT current.* FROM (${this.removalPlan()}) current
      WHERE NOT EXISTS(SELECT 1 FROM ${this.tables.removed} removed WHERE removed."Key"=current."Key")`, operation);
  }

  async captureAlternatePaths() {
    const { alternates, valid } = this.tables;
    // Native entity types are immutable. Keep the selection in SQL and read
    // the selected videos' current paths in their original resolver order.
    await this.each(`SELECT * FROM ${valid} WHERE "Video"`, async item => {
      const paths = item.LocalAlternateVersions ?? [];
      for (let offset = 0; offset < paths.length; offset += 128) {
        const keys = paths.slice(offset, offset + 128).filter(Boolean).map(pathKey);
        if (!keys.length) continue;
        this.alternatesReady ??= this.query(`CREATE TEMP TABLE ${alternates}("Key" text,"PathKey" bytea,PRIMARY KEY("Key","PathKey"));
          CREATE INDEX ON ${alternates}("PathKey")`);
        await this.alternatesReady;
        await this.query(`INSERT INTO ${alternates} SELECT $1,path FROM unnest($2::bytea[]) path
          ON CONFLICT DO NOTHING`, [idKey(item.Id), keys]);
      }
    });
  }

  async hasAlternate(identityPath: OptionalPath) {
    const key = pathKey(identityPath);
    if (!this.alternatesReady) return false;
    await this.alternatesReady;
    return (await this.query<{ present: boolean }>(`SELECT EXISTS(SELECT 1 FROM ${this.tables.alternates} WHERE "PathKey"=$1) AS present`, [key])).rows[0].present;
  }

  async primaryFor<Result>(paths: readonly OptionalPath[], operation: (item: ValidationItem, slot: string) => Work<Result>) {
    // Each path array belongs to one already captured Video, never a library
    // candidate set. The winner and its valid-child order are selected by SQL.
    const keys = paths.filter(Boolean).map(pathKey);
    if (!this.alternatesReady || !keys.length) return;
    await this.alternatesReady;
    const row = (await this.query<Pick<SlotRow, 'SlotKey'>>(`SELECT valid."SlotKey" FROM ${this.tables.valid} valid WHERE EXISTS(
      SELECT 1 FROM ${this.tables.alternates} alternate WHERE alternate."Key"=valid."Key" AND alternate."PathKey"=ANY($1::bytea[]))
      ORDER BY valid."Ordinal" LIMIT 1`, [keys])).rows[0];
    if (row) return this.cohort.withSlot(row.SlotKey, item => operation(item, row.SlotKey));
  }

  async reattach(reattach: (store: Parameters<typeof reattachUserData>[0], item: ValidationItem,
    options: Parameters<typeof reattachUserData>[2]) => Work<unknown>, signal?: AbortSignal) {
    const t = this.tables;
    if (!(await this.query<{ present: boolean }>(`SELECT EXISTS(SELECT 1 FROM ${t.removed}) AS present`)).rows[0].present) return;
    signal?.throwIfAborted();
    this.reattachReady ??= this.query(`CREATE TEMP TABLE ${t.keys}("Key" bytea PRIMARY KEY);
      CREATE TEMP TABLE ${t.matches}("Ordinal" bigint PRIMARY KEY,"SlotKey" uuid NOT NULL)`);
    await this.reattachReady;
    // Freeze the complete key intersection before reattaching the first child.
    // A later key failure must not leave an earlier reattachment committed.
    await this.eachPage(`SELECT * FROM ${t.removed}`, async items => {
      const keys = await postgresUserDataKeyMap(this.session, items);
      await this.query(`INSERT INTO ${t.keys} SELECT unnest($1::bytea[]) ON CONFLICT DO NOTHING`,
        [items.flatMap(item => keys.get(idKey(item.Id))).map(encode)]);
    });
    await this.eachPage(`SELECT * FROM ${t.valid}`, async items => {
      const keys = await postgresUserDataKeyMap(this.session, items);
      const rows = items.flatMap(item => {
        const entries = keys.get(idKey(item.Id));
        if (!entries) throw new TypeError("Cannot read properties of undefined (reading 'map')");
        return entries.map(key => [idKey(item.Id), encode(key)]);
      });
      await this.query(`INSERT INTO ${t.matches} SELECT DISTINCT valid."Ordinal",valid."SlotKey"
        FROM unnest($1::text[],$2::bytea[]) requested(item_key,data_key)
        JOIN ${t.valid} valid ON valid."Key"=requested.item_key JOIN ${t.keys} removed ON removed."Key"=requested.data_key`,
      [rows.map(row => row[0]), rows.map(row => row[1])]);
    });
    await this.each(`SELECT * FROM ${t.matches}`, item => reattach(this.store, item, { signal }));
  }

  async accessible() {
    const view = await this.cohort.view({ session: this.session, plan: {
      text: `SELECT row_number() OVER(ORDER BY "AccessibleOrdinal") AS "Ordinal","AccessibleSlot" AS "SlotKey"
        FROM ${this.tables.valid} WHERE "AccessibleSlot" IS NOT NULL`, values: [] } });
    return metadataChildSequence(view, this.linkedChildren, this.store);
  }

  async close() {
    if (this.session.connectionReleaseError) return;
    try { await this.query(`DROP TABLE IF EXISTS ${Object.values(this.tables).join(',')}`); }
    catch (error) { this.session.discardConnection(error); throw error; }
  }
}

export async function withFolderValidationScope<Result>(options: Omit<ValidationScopeOptions, 'linkedChildren'> & { linkedChildren?: CohortLinkStore },
  operation: (scope: FolderValidationScope) => Work<Result>): Promise<Result> {
  const { linkedChildren } = options;
  if (linkedChildren == null) throw new TypeError(`Cannot read properties of ${linkedChildren} (reading 'admitScope')`);
  const cohort = await createNativeItemCohort({ linkedChildren,
    resolveLiveItem: id => options.library.itemCreation?.getCachedItemById?.(id) });
  const scope = new FolderValidationScope({ session: options.session, store: options.store,
    library: options.library, linkedChildren, parent: options.parent }, cohort);
  let failure: unknown, failed = false;
  try { await scope.capture(); return await operation(scope); }
  catch (error) { failure = error; failed = true; throw error; }
  finally {
    await releaseResources(failed, failure, [() => scope.close(), () => cohort.release()]);
  }
}
