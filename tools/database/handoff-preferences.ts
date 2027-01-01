import { createHash } from 'node:crypto';
import { quoteIdentifier as q } from '../../src/database/model.js';
import { nativeTextBytes } from '../../src/database/native-text.js';
import { nativeTextSql } from '../../src/database/native-text-sql.js';
import { canonicalInstanceBinding, PostgresDatabase } from '../../src/database/postgres.js';
import { metadataVolumeIdentity } from '../../src/migration/metadata-volume.js';
import type { PreferenceSeal } from '../../src/migration/offline-handoff.js';
import { verifyWatchSnapshot } from '../../src/sessions/cross-source-watch.js';
import { readExplicitPostgresSchema } from './cli-common.ts';

const setupKey = 'localHandoffPreferences:v1';
const invalid = () => new Error('The local handoff preferences or installation changed.');
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const state = (schema: string) => q(schema + '__mm') + '.state';
const selection = `key LIKE 'clientWatch:v1:%' OR key LIKE 'liveTvChannelDisabled:%'
  OR key LIKE 'liveTvChannelNoGuide:%' OR key LIKE 'liveTvChannelOrder:%'`;

export type PreferenceRestore = { previous: string; setup: string; serverId: string; seal: PreferenceSeal };
type Preference = { key: string; value: string };

// The selector and its stopped writer establish authority. A matching server
// name, an imported manifest or an installation-size receipt never does.
async function owner(db: PostgresDatabase, schema: string) {
  readExplicitPostgresSchema({ '--schema': schema });
  const result = await db.client.query<{ application: string; control: string }>(
    `SELECT a.oid::text AS application, n.oid::text AS control
     FROM pg_catalog.pg_namespace a JOIN pg_catalog.pg_namespace n ON n.nspname=$2
     JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relname='state'
     WHERE a.nspname=$1 AND c.relkind='r' AND a.nspowner=CURRENT_USER::regrole
       AND n.nspowner=a.nspowner AND c.relowner=a.nspowner`, [schema, schema + '__mm']);
  const names = result.rows[0];
  if (!names) throw invalid();
  const { rows } = await db.client.query<Preference>(
    `SELECT key, value FROM ONLY ${state(schema)} WHERE key IN ('schemaCreation','instanceBinding')`);
  const records = Object.fromEntries(rows.map(row => [row.key, JSON.parse(row.value)]));
  const created = records.schemaCreation;
  if (typeof created?.id !== 'string' || created.applicationOid !== names.application || created.controlOid !== names.control)
    throw invalid();
  return { schema, created, binding: canonicalInstanceBinding(records.instanceBinding) };
}

async function identities(db: PostgresDatabase, schema: string, channels: boolean) {
  const guid = nativeTextSql(schema).guidKey('"Id"');
  const { rows } = await db.client.query<{ id: string; identity: string }>(channels
    ? `SELECT ${guid} AS id, encode("ExternalId",'hex') AS identity FROM ONLY ${q(schema)}."BaseItems"
       WHERE "Type"=$1 AND "ExternalId" IS NOT NULL`
    : `SELECT ${guid} AS id, "InternalId"::text AS identity FROM ONLY ${q(schema)}."Users"`,
  channels ? [nativeTextBytes('MediaBrowser.Controller.LiveTv.LiveTvChannel')] : []);
  const unique = new Map<string, string>();
  for (const { id, identity } of rows) {
    if (unique.has(id)) throw invalid();
    unique.set(id, identity);
  }
  return unique;
}

function check({ key, value }: Preference) {
  const watch = /^clientWatch:v1:([a-f0-9]{32}):(event|state):([a-f0-9]{64})$/.exec(key);
  if (watch) {
    if (watch[2] === 'state') verifyWatchSnapshot(watch[3], value);
    else if (!/^[a-f0-9]{64}$/.test(value)) throw invalid();
    return { id: watch[1], channel: false };
  }
  const station = /^liveTvChannel(Disabled|Order|NoGuide):([a-f0-9]{32})$/.exec(key);
  if (!station || (station[1] === 'Order'
    ? !/^(?:0|[1-9][0-9]{0,9})$/.test(value) || Number(value) > 2147483647 : value !== 'true')) throw invalid();
  return { id: station[2], channel: true };
}

// Read the stopped control table in bounded pages. The same snapshot covers
// identity checks and all target writes, including a retry after publication
// was interrupted. Divergent target rows must never be overwritten.
async function inventory(db: PostgresDatabase, previous: string, serverId: string, restore = false) {
  if (!restore && !(await db.client.query(`SELECT 1 FROM ONLY ${state(previous)} WHERE ${selection} LIMIT 1`)).rowCount)
    return;
  const source = await owner(db, previous);
  if (source.binding.serverId !== serverId) throw invalid();
  const digest = createHash('sha256').update(JSON.stringify(source));
  const tables = new Map<boolean, { from: Map<string, string>; to?: Map<string, string> }>();
  let total = 0, copied = 0;
  await db.client.query(`DECLARE local_preferences NO SCROLL CURSOR FOR
    SELECT key, value FROM ONLY ${state(previous)} WHERE ${selection} ORDER BY key COLLATE "C"`);
  for (;;) {
    const { rows } = await db.client.query<Preference>('FETCH FORWARD 256 FROM local_preferences');
    if (!rows.length) break;
    const batch: Preference[] = [];
    for (const row of rows) {
      const { id, channel } = check(row);
      let table = tables.get(channel);
      if (!table) {
        table = { from: await identities(db, previous, channel),
          to: restore ? await identities(db, db.schemaName, channel) : undefined };
        tables.set(channel, table);
      }
      const identity = table.from.get(id);
      digest.update(JSON.stringify([row.key, row.value, identity]));
      total++;
      // A deleted user, a recreated account with the same name, or a
      // different provider's channel cannot inherit the old preferences.
      if (identity && table.to?.get(id) === identity) batch.push(row);
    }
    if (!batch.length) continue;
    const values = [batch.map(row => row.key), batch.map(row => row.value)];
    const target = state(db.schemaName);
    await db.client.query(`INSERT INTO ${target} (key,value) SELECT * FROM unnest($1::text[],$2::text[])
      ON CONFLICT (key) DO NOTHING`, values);
    const verified = await db.client.query(`SELECT 1 FROM ONLY ${target}
      JOIN unnest($1::text[],$2::text[]) expected(key,value) USING (key,value)`, values);
    if (verified.rowCount !== batch.length) throw invalid();
    copied += batch.length;
  }
  await db.client.query('CLOSE local_preferences');
  if (restore) {
    const count = await db.client.query<{ count: string }>(`SELECT count(*)::text AS count FROM ONLY ${state(db.schemaName)}
      WHERE ${selection}`);
    if (count.rows[0].count !== String(copied)) throw invalid();
  }
  return total ? digest.digest('hex') : undefined;
}

export async function sealPreferences(connectionString: string, schema: string, serverId: string) {
  const db = await PostgresDatabase.open({ connectionString, schema, deferRuntimeSchemaInitialization: true });
  try {
    return await db.transaction(tx => inventory(tx, schema, serverId), { readOnly: true, isolation: 'repeatable-read' });
  } finally { await db.close(); }
}

export async function preferenceStorage(direction: string, data: string, artworkId: string) {
  return hash([direction, await metadataVolumeIdentity(data, 'source'), artworkId]);
}

// Only stageHandoffSetup can grant its own empty setup permission to restore
// the previous writer's state. Bind the grant to this exact schema creation.
export async function grantPreferences(db: PostgresDatabase, previous: string, seal: PreferenceSeal) {
  const value = JSON.stringify({ previous, setup: hash(await owner(db, db.schemaName)), seal });
  await db.setState(setupKey, value, { ifAbsent: true });
  if (await db.getState(setupKey) !== value) throw invalid();
}

export async function reviewPreferences(connectionString: string, setup: string, previous: string | undefined,
  serverId: string, direction: string, data: string, artworkId: string): Promise<PreferenceRestore | undefined> {
  const db = await PostgresDatabase.open({ connectionString, schema: setup, deferRuntimeSchemaInitialization: true });
  try {
    const raw = await db.getState(setupKey);
    if (!raw) return;
    const grant = JSON.parse(raw);
    if (grant.seal.storage !== await preferenceStorage(direction, data, artworkId)) {
      if (grant.previous === previous) throw invalid();
      return;
    }
    if (!previous || previous === setup || grant.previous !== previous || grant.setup !== hash(await owner(db, setup)))
      throw invalid();
    return { previous, setup, serverId, seal: grant.seal };
  } finally { await db.close(); }
}

export async function restorePreferences(connectionString: string, schema: string, plan: PreferenceRestore) {
  const { previous, setup, serverId, seal } = plan;
  if (schema === previous || schema === setup || previous === setup) throw invalid();
  const db = await PostgresDatabase.open({ connectionString, schema, deferRuntimeSchemaInitialization: true });
  try {
    await db.transaction(async tx => {
      const wizard = await owner(tx, setup);
      const grant = await tx.client.query<Preference>(`SELECT key,value FROM ONLY ${state(setup)} WHERE key=$1`, [setupKey]);
      if (grant.rows[0]?.value !== JSON.stringify({ previous, setup: hash(wizard), seal }) ||
          (await owner(tx, schema)).binding.serverId !== serverId ||
          await inventory(tx, previous, serverId, true) !== seal.digest) throw invalid();
    }, { isolation: 'repeatable-read' });
  } finally { await db.close(); }
}
