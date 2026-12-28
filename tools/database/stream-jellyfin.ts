import path from 'node:path';
import { isServerIdentity } from '../../src/core/server-identity.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { sendJellyfinDatabase, receiveJellyfinDatabase } from '../../src/migration/jellyfin-stream.js';
import { isCliEntry } from '../cli-entry.ts';
import { parseNamedOptions, readExplicitPostgresSchema, readExplicitPostgresUrl, runDatabaseCli } from './cli-common.ts';
import { directory } from '../../src/migration/emby/files.js';

const usage = `
Usage:
  npm --silent run db:send -- --schema <schema> --postgres-url-env <variable> --expect-server-id <id>
  npm --silent run db:receive -- --output <new-absolute-local-file> --expect-server-id <id>

Send the database through a trusted byte-preserving pipe, e.g. SSH with
a verified host key and no TTY. Leave stderr separate. Never log the pipe
or send the stream to a terminal. It contains private server and user data.
Run the sender on a stopped MediaManager installation, with PostgreSQL
available. Run the receiver on the destination. Verify the receipt and
restore matching configuration, metadata, private databases and mounts
before starting Jellyfin. Existing output and recovery files are refused.
`;

if (isCliEntry(import.meta)) {
  const [action, ...argv] = process.argv.slice(2);
  if (action === 'send') {
    // All human messages, including failures, belong on stderr. A broken
    // pipe rejects the pending write and ends the read-only transaction.
    let pipeError: Error | undefined;
    process.stdout.on('error', error => { pipeError = error; });
    process.exitCode = await runDatabaseCli({ argv, usage, stdout: process.stderr, async operation(args) {
      if (process.stdout.isTTY) throw new Error('Refusing to send private database contents to a terminal.');
      const options = parseNamedOptions(args, { required: ['--schema', '--postgres-url-env', '--expect-server-id'] });
      const id = options['--expect-server-id'];
      if (!isServerIdentity(id)) throw new Error('Check the expected server identity.');
      const schema = readExplicitPostgresSchema(options);
      const connectionString = readExplicitPostgresUrl(options, process.env);
      const database = await PostgresDatabase.open({ connectionString, schema, deferRuntimeSchemaInitialization: true });
      try {
        await sendJellyfinDatabase(database, id, chunk => new Promise<void>((resolve, reject) => {
          if (pipeError) return reject(pipeError);
          process.stdout.write(chunk, error => error ? reject(error) : resolve());
        }));
        return { serverId: id, sent: true };
      } finally { await database.close(); }
    } });
  } else if (action === 'receive') {
    process.exitCode = await runDatabaseCli({ argv, usage, async operation(args) {
      if (process.stdin.isTTY) throw new Error('A database pipe is required on standard input.');
      const options = parseNamedOptions(args, { required: ['--expect-server-id', '--output'] });
      const output = options['--output'], id = options['--expect-server-id'];
      if (!path.isAbsolute(output) || output.startsWith('\\\\')) throw new Error('Choose an absolute local output file.');
      await directory(path.dirname(output));
      const receipt = await receiveJellyfinDatabase(process.stdin, output, id);
      return { serverId: id, output, ...receipt };
    } });
  } else {
    process.stderr.write(usage);
    process.exitCode = 2;
  }
}
