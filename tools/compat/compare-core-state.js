import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SqliteDatabase } from '../../src/database/sqlite.js';

const id = value => value?.replaceAll('-', '').toLowerCase();

export function compareCoreStateDatabases(reference, candidate, ids) {
  const differences = [];
  const users = new Set([id(ids.adminId), id(ids.readerId)].filter(Boolean));
  const ignoredAlways = new Set(['LastLoginDate', 'LastActivityDate', 'RowVersion']);
  const surrogateIdTables = new Set(['Permissions', 'Preferences', 'AccessSchedules']);
  const guidColumns = new Set(['Id', 'UserId', 'ItemId']);
  const equalValue = (column, left, right) => guidColumns.has(column) ? id(left) === id(right) : left === right;
  for (const name of ['Users', 'Permissions', 'Preferences', 'AccessSchedules', 'UserData']) {
    const select = db => db.rows(name).filter(row => users.has(id(name === 'Users' ? row.Id : row.UserId)));
    const expected = select(reference), actual = select(candidate);
    const key = row => {
      if (name === 'Users') return id(row.Id);
      if (name === 'UserData') return `${id(row.UserId)}/${id(row.ItemId)}/${row.CustomDataKey}`;
      if (name === 'AccessSchedules') return `${id(row.UserId)}/${row.DayOfWeek}/${row.StartHour}/${row.EndHour}`;
      return `${id(row.UserId)}/${row.Kind ?? row.Id}`;
    };
    const columns = row => Object.keys(row).filter(column => !ignoredAlways.has(column) && !(column === 'Id' && surrogateIdTables.has(name)));
    const actualByKey = new Map();
    for (const row of actual) {
      const rowKey = key(row);
      if (!actualByKey.has(rowKey)) actualByKey.set(rowKey, []);
      actualByKey.get(rowKey).push(row);
    }
    // Match equal rows first so the order of duplicate business keys is immaterial.
    const unmatched = expected.filter(row => {
      const group = actualByKey.get(key(row));
      const compared = columns(row);
      const index = group?.findIndex(found => compared.every(column => equalValue(column, row[column], found[column]))) ?? -1;
      if (index < 0) return true;
      group.splice(index, 1);
      return false;
    });
    for (const row of unmatched) {
      const rowKey = key(row);
      const found = actualByKey.get(rowKey)?.shift();
      if (!found) { differences.push({ table: name, key: rowKey, missing: true }); continue; }
      for (const column of columns(row)) {
        if (!equalValue(column, row[column], found[column])) differences.push({ table: name, key: rowKey, column,
          ...(column === 'Password' ? { valuesRedacted: true } : { expected: row[column], actual: found[column] }) });
      }
    }
    for (const group of actualByKey.values()) {
      for (const row of group) differences.push({ table: name, key: key(row), unexpected: true });
    }
  }
  const report = { checkedAt: new Date().toISOString(), tables: ['Users', 'Permissions', 'Preferences', 'AccessSchedules', 'UserData'],
    normalized: ['LastLoginDate: generated wall clock timestamp', 'LastActivityDate: generated wall clock timestamp', 'RowVersion/surrogate Id: non-business sequence columns', 'GUID fields: casing and hyphenation'],
    differences,
    nativeLogoutRevokedDevices: reference.rows('Devices').filter(row => row.DeviceId.startsWith('core-flow')).length === 0,
    candidateLogoutRevokedDevices: candidate.rows('Devices').filter(row => row.DeviceId.startsWith('core-flow')).length === 0 };
  report.passed = differences.length === 0 && report.nativeLogoutRevokedDevices && report.candidateLogoutRevokedDevices;
  return report;
}

if (import.meta.main) {
  const [scenario, candidateDirectory] = process.argv.slice(2);
  const ids = JSON.parse(await readFile(path.join(scenario, 'identities.json'), 'utf8'));
  const reference = new SqliteDatabase(path.join(scenario, 'reference/data/data/jellyfin.db'), { readOnly: true, requireMigrationHistory: true });
  const candidate = new SqliteDatabase(path.join(candidateDirectory, 'flow-final.db'), { readOnly: true, requireMigrationHistory: true });
  try {
    const report = compareCoreStateDatabases(reference, candidate, ids);
    const json = JSON.stringify(report, (_, value) => typeof value === 'bigint' ? value.toString() : value, 2);
    await writeFile(path.join(candidateDirectory, 'state-report.json'), json);
    console.log(json);
    if (!report.passed) process.exitCode = 1;
  } finally { reference.close(); candidate.close(); }
}
