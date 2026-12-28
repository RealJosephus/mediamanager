import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { inspectInstanceConfiguration } from '../../src/configuration.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { nativeGuid, permissionNames } from '../../src/users/native.js';
import { directory, fileHash, inside } from '../../src/migration/emby/files.js';
import { canonicalProductionTarget, publishProductionTarget, resolveProductionEnvironment } from '../../src/production-target.js';
import type { ProductionEnvironment } from '../../src/production-target.js';
import type { MigrationActivation } from '../../src/http/migration-routes.js';
import { ReviewError } from './migration-plan.ts';

type Destination = { output: string; storage?: string; verified: boolean; ready?: boolean; schema?: string;
  issues?: number; loginReviews?: number; conflicts?: number };

// An administrator can finish setting passwords only after sign-in. Permit
// that one follow-up when every other imported user is actually disabled.
async function checkAccounts(env: ProductionEnvironment, schema: string, serverId: string, owner: string, expected: number) {
  const connectionString = env.MEDIAMANAGER_POSTGRES;
  if (!connectionString) throw new ReviewError('changed');
  const db = await PostgresDatabase.open({ connectionString, schema, deferRuntimeSchemaInitialization: true });
  try {
    await db.transaction(async session => {
      if ((await session.readInstanceBinding())?.serverId !== serverId) throw new ReviewError('changed');
      const users = await session.rows('Users', { columns: ['Id'] });
      const granted = async (permission: 'IsAdministrator' | 'IsDisabled') => new Set(
        (await session.rows('Permissions', { columns: ['UserId'],
          where: { Kind: permissionNames.indexOf(permission), Value: true } }))
          .map(row => nativeGuid('UserId' in row && row.UserId)));
      const admins = await granted('IsAdministrator'), disabled = await granted('IsDisabled');
      if (users.length !== expected + 1 || admins.size !== 1 || !admins.has(owner) || disabled.size !== expected ||
        disabled.has(owner) || !users.every(user => 'Id' in user && (nativeGuid(user.Id) === owner || disabled.has(nativeGuid(user.Id)))))
        throw new ReviewError('changed');
    }, { readOnly: true, isolation: 'repeatable-read' });
  } finally { await db.close(); }
}

async function privateFile(file: string) {
  if (!(await lstat(file)).isFile() || await realpath(file) !== file) throw new ReviewError('changed');
  return fileHash(file);
}

/** Only an automatically managed installation may change its own selector.
 * All paths come from the completed job. No selector is accepted over HTTP. */
export async function planActivation(selector: string, env: ProductionEnvironment, result: Destination, workspace: string, owner?: string) {
  const disabledAccounts = owner && result.conflicts === 0 && result.issues === result.loginReviews &&
    result.loginReviews && result.loginReviews > 0 ? result.loginReviews : 0;
  if ((!result.verified || result.issues || result.conflicts) && !disabledAccounts || result.ready === false || !result.schema) return;
  const output = await directory(result.output);
  if (!inside(workspace, output) || output === workspace) return;
  const next = canonicalProductionTarget({ instancePath: output, postgresSchema: result.schema,
    postgresUrlEnvironment: 'MEDIAMANAGER_POSTGRES', storageConfigurationPath: result.storage ?? null });
  const selected = await privateFile(selector);
  const old = canonicalProductionTarget(JSON.parse(await readFile(selector, 'utf8')));
  if (old.instancePath !== env.MEDIAMANAGER_INSTANCE || old.postgresSchema !== env.MEDIAMANAGER_POSTGRES_SCHEMA ||
    old.postgresUrlEnvironment !== next.postgresUrlEnvironment || old.storageConfigurationPath !== (env.MEDIAMANAGER_STORAGE ?? null)) return;
  const generation = async () => Promise.all(['system.xml', 'network.xml'].map(name => path.join(output, 'config', name))
    .concat(path.join(output, 'data/data/device.txt'), ...(result.storage ? [result.storage] : [])).map(privateFile));
  const captured = await generation();
  const settings = await inspectInstanceConfiguration(output);
  const verifyAccounts = async () => {
    if (disabledAccounts && owner) await checkAccounts(env, next.postgresSchema, settings.serverId, owner, disabledAccounts);
  };
  await verifyAccounts();
  const network = settings.networkConfiguration;
  if (!network || !Number.isInteger(network.InternalHttpPort) || !network.InternalHttpPort) return;
  const previous = path.join(path.dirname(selector), 'previous-' + randomUUID() + '.json');
  const summary = { previous, serverId: settings.serverId, serverName: settings.serverName, disabledAccounts,
    httpPort: network.InternalHttpPort, httpsPort: network.EnableHttps ? network.InternalHttpsPort : undefined,
    remote: network.EnableRemoteAccess !== false, baseUrl: network.BaseUrl || '' };
  return {
    summary,
    async prepare(failed: () => void): Promise<MigrationActivation> {
      if (await privateFile(selector) !== selected || (await generation()).some((hash, i) => hash !== captured[i]))
        throw new ReviewError('changed');
      await verifyAccounts();
      const staged = path.join(path.dirname(selector), '.' + randomUUID() + '.json');
      const provision = { ...env };
      for (const name of ['MEDIAMANAGER_INSTANCE', 'MEDIAMANAGER_STORAGE', 'MEDIAMANAGER_POSTGRES_SCHEMA']) delete provision[name];
      await publishProductionTarget(staged, next, { environment: provision });
      try {
        const digest = await privateFile(staged);
        const environment = await resolveProductionEnvironment({ ...provision, MEDIAMANAGER_TARGET: staged });
        const backup = await open(previous, 'wx', 0o600);
        try {
          await backup.writeFile(JSON.stringify(old, null, 2) + '\n');
          await backup.sync();
        } finally { await backup.close(); }
        return {
          environment,
          async commit() {
            if (await privateFile(selector) !== selected || await privateFile(staged) !== digest)
              throw new ReviewError('changed');
            await rename(staged, selector);
          },
          async cancel() {
            failed();
            await rm(staged, { force: true });
          },
        };
      } catch (error) {
        await rm(staged, { force: true });
        throw error;
      }
    },
  };
}
