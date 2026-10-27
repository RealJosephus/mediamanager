import { assertValidationOutputChild, validationPath } from '../validation/paths.ts';
import { relocateFileContent } from './relocate-paths.ts';
import { relocateDatabaseRows } from './relocate-database.ts';
import { cp, readFile, writeFile, readdir, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { SqliteDatabase } from '../../src/database/sqlite.js';

const [scenario, candidateDirectory, output, portText] = process.argv.slice(2);
const root = assertValidationOutputChild(path.resolve(output));
const port = Number(portText);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('An explicit isolated port is required.');
await mkdir(root, { recursive: false });
const sourceRoot = path.resolve(scenario, 'reference');
await cp(sourceRoot, root, { recursive: true });
await cp(path.join(candidateDirectory, 'returned.db'), validationPath(path.join(root, 'data/data/jellyfin.db')));
async function updateFiles(directory: string) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) await updateFiles(filename);
    else if (/\.(?:xml|json)$/i.test(entry.name)) {
      const before = await readFile(filename, 'utf8');
      let after = relocateFileContent(filename, before, sourceRoot, root);
      if (entry.name === 'network.xml') after = after.replace(/<(InternalHttpPort|PublicHttpPort)>\d+<\/\1>/g, (_, tag) => `<${tag}>${port}</${tag}>`);
      if (before !== after) await writeFile(filename, after);
    }
  }
}
await updateFiles(validationPath(path.join(root, 'config')));
const database = new SqliteDatabase(validationPath(path.join(root, 'data/data/jellyfin.db')), { requireMigrationHistory: true });
try { database.transaction(() => relocateDatabaseRows(database, sourceRoot, root)); }
finally { database.close(); }
await writeFile(validationPath(path.join(root, 'return-preparation.json')), JSON.stringify({ source: path.resolve(candidateDirectory), checkedAt: new Date().toISOString(), port, nativePathsRebased: true, mediaAccessVerified: false }, null, 2));
console.log(JSON.stringify({ prepared: root, port }));
