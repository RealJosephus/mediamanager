import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { relocateDatabaseRows } from '../../tools/compat/relocate-database.js';
import { relocateFileContent } from '../../tools/compat/relocate-paths.js';
import { seedAllTables } from '../database/fixtures.js';

test('fixture relocation rewrites SQLite text and JSON paths without changing numeric tokens', t => {
  const database = new SqliteDatabase(':memory:', { create: true });
  t.after(() => database.close());
  seedAllTables(database);
  const [item] = database.rows('BaseItems');
  const source = path.resolve('old-instance'), target = path.resolve('new-instance');
  const sourceFile = path.join(source, 'clip'), targetFile = path.join(target, 'clip');
  const content = '{"nested":{' + JSON.stringify(sourceFile) + ':[' + JSON.stringify(sourceFile)
    + ',9223372036854775807,-9223372036854775808,-0,1.2300e+12]},"__proto__":null}';
  database.update('BaseItems', { Id: item.Id }, { Path: sourceFile, Data: content });
  database.transaction(() => relocateDatabaseRows(database, source, target));
  const [relocated] = database.rows('BaseItems');
  assert.equal(relocated.Path, targetFile);
  assert.equal(relocated.Data, content.replaceAll(JSON.stringify(sourceFile), JSON.stringify(targetFile)));
  assert.equal(relocated.RunTimeTicks, item.RunTimeTicks);
  const file = relocateFileContent('settings.json', content + '\n', source, target);
  assert.ok(file.endsWith('\n'));
  assert.match(file, /9223372036854775807,\s*-9223372036854775808,\s*-0,\s*1\.2300e\+12/u);
  assert.ok(Object.hasOwn(JSON.parse(file), '__proto__'));
});
