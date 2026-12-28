import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalNativeSqliteSchema } from '../database/sqlite-schema.js';
import { pinnedNativeSqliteMigrationHistory } from '../database/native-envelope.js';

/** Only for newly created instances. Never rewrite a stopped template. */
export async function writeInitialSettings(root: string, port: number, hasAdministrator: boolean,
  { createMetadata = true } = {}) {
  for (const name of [...createMetadata ? ['data/metadata'] : [], 'cache', 'log']) {
    await mkdir(path.join(root, name), { recursive: true, mode: 0o700 });
  }
  const file = (name: string, xml: string) => writeFile(path.join(root, 'config', name),
    '<?xml version="1.0" encoding="utf-8"?>\n' + xml + '\n', { flag: 'wx', mode: 0o600 });
  await file('system.xml', '<ServerConfiguration><IsStartupWizardCompleted>' + hasAdministrator + '</IsStartupWizardCompleted>'
    + '<ServerName>MediaManager</ServerName><UICulture>en-US</UICulture><MetadataCountryCode>US</MetadataCountryCode>'
    + '<PreferredMetadataLanguage>en</PreferredMetadataLanguage><ContentTypes/></ServerConfiguration>');
  await file('network.xml', '<NetworkConfiguration><EnableRemoteAccess>false</EnableRemoteAccess>'
    + '<InternalHttpPort>' + port + '</InternalHttpPort><PublicPort>' + port + '</PublicPort></NetworkConfiguration>');
}

/** Create the offline seed used to bind a new PostgreSQL instance. The
 * server never opens this SQLite file for live reads or writes. */
export async function createInstanceSeed(root: string, serverId: string) {
  const data = path.join(root, 'data', 'data');
  await mkdir(data, { recursive: true, mode: 0o700 });
  await mkdir(path.join(root, 'config'), { mode: 0o700 });
  await writeFile(path.join(data, 'device.txt'), serverId, { flag: 'wx', mode: 0o600 });
  const file = path.join(data, 'jellyfin.db');
  await writeFile(file, '', { flag: 'wx', mode: 0o600 });
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN');
    for (const ddl of canonicalNativeSqliteSchema().ddl.sort(
      (a, b) => Number(!a.startsWith('CREATE TABLE')) - Number(!b.startsWith('CREATE TABLE')),
    )) db.exec(ddl);
    const put = db.prepare('INSERT INTO __EFMigrationsHistory VALUES(?,?)');
    for (const { MigrationId, ProductVersion } of pinnedNativeSqliteMigrationHistory) put.run(MigrationId, ProductVersion);
    db.exec('COMMIT');
  } finally { db.close(); }
}
