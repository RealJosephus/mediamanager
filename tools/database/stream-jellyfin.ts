import path from 'node:path';
import { statfs } from 'node:fs/promises';
import { assertNewSqliteDestination, sqliteDestinationIdentity } from '../../src/migration/database-transfer.js';
import { isServerIdentity } from '../../src/core/server-identity.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { sendJellyfinDatabase, receiveJellyfinDatabase } from '../../src/migration/jellyfin-stream.js';
import { isCliEntry } from '../cli-entry.ts';
import { cliError, databaseCliExitCodes, parseNamedOptions, readExplicitPostgresSchema, readExplicitPostgresUrl, runDatabaseCli, writeJsonLine } from './cli-common.ts';
import { migrationWriteFailure } from './migration-write-failure.ts';
import { directory } from '../../src/migration/emby/files.js';
import { receiveInstance } from './instance-receiver.ts';
import { connectInstanceReceiver } from './ssh-receiver.ts';

const usage = `
Usage:
  npm --silent run db:send -- --schema <schema> --postgres-url-env <variable> --expect-server-id <id>
  npm --silent run db:receive -- --output <new-absolute-local-file> --expect-server-id <id>
  node tools/database/stream-jellyfin.ts receiver --output <new-absolute-local-file> --expect-server-id <id>
  node tools/database/stream-jellyfin.ts instance-receiver --output <private-bundle> --libraries <approved-paths.json> --expect-server-id <id>
  node tools/database/stream-jellyfin.ts instance-send --instance <root> --receiver <alias> [--ssh-config <file>] --expect-server-id <id> --schema <schema> --postgres-url-env <variable> [--output <remote-bundle> --destination <review-digest> --stopped confirmed --private confirmed]

Send the database through a trusted byte-preserving pipe, e.g. SSH with
a verified host key and no TTY. Leave stderr separate. Never log the pipe
or send the stream to a terminal. It contains private server and user data.
Run the sender on a stopped MediaManager installation, with PostgreSQL
available. Run the receiver on the destination. Verify the receipt and
restore matching configuration, metadata, private databases and mounts
before starting Jellyfin. Existing output and recovery files are refused.
Use receiver only as a dedicated SSH remote command. It announces the
destination to the source before reading. An empty pipe is a review only.
Use instance-receiver on a separate restricted key for full installations.
Run instance-send first without the four delivery options to review.
`;

// A receiver can exhaust its volume after accepting the manifest. SSH
// forwards this status even if the remaining binary input is cut short.
function reportReceiverFailure(error: unknown): never {
  // The sender may be waiting for our manifest reply with its pipe open.
  // Release the pending stdin reader so SSH can deliver EOF and our status.
  process.stdin.destroy();
  if (migrationWriteFailure(error) === 'storage-full') {
    throw cliError('RECEIVER_SPACE', 'Insufficient space on the receiving volume.', databaseCliExitCodes.receiverSpace, error);
  }
  throw error;
}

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
  } else if (action === 'instance-receiver') {
    process.exitCode = await runDatabaseCli({ argv, usage, async operation(args) {
      if (process.stdin.isTTY || process.stdout.isTTY) throw new Error('Use an authenticated SSH pipe without a TTY.');
      const options = parseNamedOptions(args, { required: ['--expect-server-id', '--output', '--libraries'] });
      return receiveInstance({ serverId: options['--expect-server-id'], output: options['--output'],
        libraries: options['--libraries'] }, process.stdin, process.stdout).catch(reportReceiverFailure);
    } });
  } else if (action === 'instance-send') {
    process.exitCode = await runDatabaseCli({ argv, usage, async operation(args) {
      const options = parseNamedOptions(args, { required: ['--expect-server-id', '--instance', '--receiver', '--schema', '--postgres-url-env'],
        optional: ['--ssh-config', '--output', '--destination', '--stopped', '--private'] });
      const { '--expect-server-id': id, '--receiver': alias, '--ssh-config': config,
        '--output': output, '--destination': destination } = options;
      if (!isServerIdentity(id) || !path.isAbsolute(options['--instance'])) throw new Error(usage);
      const source = await directory(options['--instance']);
      const schema = readExplicitPostgresSchema(options);
      const connectionString = readExplicitPostgresUrl(options, process.env);
      if (!output && !destination && !options['--stopped'] && !options['--private'])
        return { review: true, ...await connectInstanceReceiver(alias, id, source, config) };
      if (!output || !destination || options['--stopped'] !== 'confirmed' || options['--private'] !== 'confirmed')
        throw new Error(usage);
      const database = await PostgresDatabase.open({ connectionString, schema, deferRuntimeSchemaInitialization: true });
      try {
        return { verified: true, ...await connectInstanceReceiver(alias, id, source, config, { output, destination, database }) };
      } finally { await database.close(); }
    } });
  } else if (action === 'receive' || action === 'receiver') {
    process.exitCode = await runDatabaseCli({ argv, usage, async operation(args) {
      if (process.stdin.isTTY) throw new Error('A database pipe is required on standard input.');
      const options = parseNamedOptions(args, { required: ['--expect-server-id', '--output'] });
      const output = path.resolve(options['--output']), id = options['--expect-server-id'];
      if (!path.isAbsolute(options['--output']) || output.startsWith('\\\\')) throw new Error('Choose an absolute local output file.');
      if (!isServerIdentity(id)) throw new Error('Check the expected server identity.');
      const parent = await directory(path.dirname(output));
      const destination = await sqliteDestinationIdentity(output);
      if (action === 'receiver') {
        await assertNewSqliteDestination(output);
        const disk = await statfs(parent, { bigint: true });
        writeJsonLine(process.stdout, { receiver: 'MediaManager', serverId: id, output, destination,
          availableBytes: String(disk.bsize * disk.bavail) });
        const input = process.stdin[Symbol.asyncIterator]();
        const first = await input.next();
        if (first.done) return { review: true, destination };
        async function* bytes() {
          yield first.value;
          for (;;) {
            const chunk = await input.next();
            if (chunk.done) return;
            yield chunk.value;
          }
        }
        const receipt = await receiveJellyfinDatabase(bytes(), output, id, { destination }).catch(reportReceiverFailure);
        return { serverId: id, output, destination, verified: receipt.verified, streamSha256: receipt.streamSha256,
          pendingLogins: receipt.pendingLogins, tables: receipt.tables.length };
      }
      const receipt = await receiveJellyfinDatabase(process.stdin, output, id, { destination });
      return { serverId: id, output, ...receipt };
    } });
  } else {
    process.stderr.write(usage);
    process.exitCode = 2;
  }
}
