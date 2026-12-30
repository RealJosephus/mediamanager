import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { inspectInstanceConfiguration } from '../../src/configuration.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { AUTHENTICATION_PROVIDER, equalsIgnoreCase, nativeGuid, permissionNames } from '../../src/users/native.js';
import { directory, fileHash, inside } from '../../src/migration/emby/files.js';
import { mediaFoldersUnchanged, type ReviewedMediaFolder } from '../../src/migration/library-storage-plan.js';
import { canonicalProductionTarget, publishProductionTarget, resolveProductionEnvironment } from '../../src/production-target.js';
import type { ProductionEnvironment } from '../../src/production-target.js';
import type { MigrationActivation } from '../../src/http/migration-routes.js';
import { ReviewError } from './migration-plan.ts';
import { inspectMetadata } from '../../src/migration/metadata-inventory.js';

export type Destination = { output: string; storage?: string; verified: boolean; ready?: boolean; schema?: string; restoredServerId?: string;
  administratorIds?: readonly string[];
  issues?: number; loginReviews?: number; loginAccountIds?: readonly string[]; conflicts?: number; playbackNotes?: number };

// Check the owner and pending accounts without treating other working
// logins or accounts deliberately disabled at the source as failures.
async function checkAccounts(env: ProductionEnvironment, schema: string, serverId: string, expected: readonly string[] | undefined,
  pending: readonly string[], startup: boolean) {
  const connectionString = env.MEDIAMANAGER_POSTGRES;
  if (!connectionString) throw new ReviewError('changed');
  const db = await PostgresDatabase.open({ connectionString, schema, deferRuntimeSchemaInitialization: true });
  try {
    return await db.transaction(async session => {
      if ((await session.readInstanceBinding())?.serverId !== serverId) throw new ReviewError('changed');
      const users = await session.rows('Users', { columns: ['Id', 'Username', 'AuthenticationProviderId'] });
      const granted = async (permission: 'IsAdministrator' | 'IsDisabled') => new Set(
        (await session.rows('Permissions', { columns: ['UserId'],
          where: { Kind: permissionNames.indexOf(permission), Value: true } }))
          .map(row => nativeGuid('UserId' in row && row.UserId)));
      const admins = await granted('IsAdministrator'), disabled = await granted('IsDisabled');
      const names = new Map(users.map(user => {
        if (!('Id' in user && 'Username' in user && typeof user.Username === 'string')) throw new ReviewError('changed');
        return [nativeGuid(user.Id), user.Username] as const;
      }));
      const active = [...admins].filter(id => names.has(id) && !disabled.has(id));
      if (startup && !users.some(user => 'Id' in user && active.includes(nativeGuid(user.Id)) &&
        'AuthenticationProviderId' in user && typeof user.AuthenticationProviderId === 'string' &&
        equalsIgnoreCase(user.AuthenticationProviderId, AUTHENTICATION_PROVIDER))) throw new ReviewError('original-login');
      if (!active.length || expected && (admins.size !== expected.length || expected.some(id => !active.includes(id)))
        || pending.some(id => !names.has(id) || !disabled.has(id) || admins.has(id)))
        throw new ReviewError('changed');
      return { ids: [...names.keys()].sort(), admins: [...admins].sort().map(id => [id, names.get(id)]), disabled: [...disabled].sort(),
        loginNames: pending.map(id => names.get(id)!) };
    }, { readOnly: true, isolation: 'repeatable-read' });
  } finally { await db.close(); }
}

async function privateFile(file: string) {
  if (!(await lstat(file)).isFile() || await realpath(file) !== file) throw new ReviewError('changed');
  return fileHash(file);
}

// A first import must come up at sign-in even on a manually launched instance.
export async function checkImportedLogin(env: ProductionEnvironment, result: Destination) {
  const { configuration, serverId } = await inspectInstanceConfiguration(result.output);
  if (!result.schema || configuration.IsStartupWizardCompleted !== true) throw new ReviewError('original-login');
  return checkAccounts(env, result.schema, serverId, result.administratorIds, result.loginAccountIds ?? [], true);
}

// A late mount must not authorize a different selector or a changed account
// set. The caller persists only a digest of these private checks.
export async function checkImportTarget(selector: string | undefined, env: ProductionEnvironment, result: Destination) {
  const selected = selector && await privateFile(selector);
  if (selector) {
    const old = canonicalProductionTarget(JSON.parse(await readFile(selector, 'utf8')));
    if (old.instancePath !== env.MEDIAMANAGER_INSTANCE || old.postgresSchema !== env.MEDIAMANAGER_POSTGRES_SCHEMA ||
      old.postgresUrlEnvironment !== 'MEDIAMANAGER_POSTGRES' || old.storageConfigurationPath !== (env.MEDIAMANAGER_STORAGE ?? null))
      throw new ReviewError('changed');
  }
  return [selected, await checkImportedLogin(env, result)];
}

/** Only an automatically managed installation may change its own selector.
 * All paths come from the completed job. No selector is accepted over HTTP. */
export async function planActivation(selector: string, env: ProductionEnvironment, result: Destination, workspace: string,
  owner?: string, media: readonly ReviewedMediaFolder[] = [], startup = false) {
  const disabledAccounts = result.loginReviews ?? 0, playbackNotes = result.playbackNotes ?? 0;
  const followUps = disabledAccounts + playbackNotes;
  const pending = result.loginAccountIds ?? [];
  const expectedAdmins = owner ? result.administratorIds ?? [owner] : undefined;
  if (owner && (!expectedAdmins?.includes(owner) || new Set(expectedAdmins).size !== expectedAdmins.length)) return;
  if (pending.length !== disabledAccounts || new Set(pending).size !== pending.length) return;
  if (!result.schema || result.ready === false || result.conflicts) return;
  if (followUps) {
    if (!owner && !result.restoredServerId || result.ready !== true || result.conflicts !== 0 || result.issues !== followUps ||
      !Number.isSafeInteger(playbackNotes) || playbackNotes < 0) return;
  } else if (!result.verified || result.issues) return;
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
  const files = await generation();
  const settings = await inspectInstanceConfiguration(output);
  const artwork = async () => {
    const { revision } = await inspectMetadata(settings.metadataPath, settings.metadataPath === path.join(output, 'data/metadata'))
      .catch(() => { throw new ReviewError('changed'); });
    return revision;
  };
  const captured = [...files, await artwork()];
  if (result.restoredServerId && (owner || result.restoredServerId !== settings.serverId)) return;
  if (startup && settings.configuration.IsStartupWizardCompleted !== true) throw new ReviewError('original-login');
  const verifyAccounts = async () => startup || owner || result.restoredServerId
    ? checkAccounts(env, next.postgresSchema, settings.serverId, expectedAdmins, pending, startup) : undefined;
  const accounts = await verifyAccounts();
  const network = settings.networkConfiguration;
  if (!network || !Number.isInteger(network.InternalHttpPort) || !network.InternalHttpPort) return;
  const previous = path.join(path.dirname(selector), 'previous-' + randomUUID() + '.json');
  const previousContents = JSON.stringify(old, null, 2) + '\n';
  const previousHash = createHash('sha256').update(previousContents).digest('hex');
  let retained = false;
  const summary = { previous, serverId: settings.serverId, serverName: settings.serverName, disabledAccounts,
    ...!startup && accounts?.loginNames.length && { loginNames: accounts.loginNames },
    httpPort: network.InternalHttpPort, httpsPort: network.EnableHttps ? network.InternalHttpsPort : undefined,
    remote: network.EnableRemoteAccess !== false, baseUrl: network.BaseUrl || '' };
  // Catch a disconnected mount while the current server is still online.
  // Check again after it drains in case the files changed in the meantime.
  const verify = async () => {
    if (await privateFile(selector) !== selected || (await generation()).some((hash, i) => hash !== captured[i])
      || await artwork() !== captured[files.length])
      throw new ReviewError('changed');
    if (retained && await privateFile(previous).catch(() => undefined) !== previousHash) throw new ReviewError('changed');
    if (JSON.stringify(await verifyAccounts()) !== JSON.stringify(accounts)) throw new ReviewError('changed');
    if (!await mediaFoldersUnchanged(media)) throw new ReviewError('mounts');
  };
  // Only the server keeps this check. A new process must verify the original
  // selector, target files and account set before presenting the switch again.
  const generationId = createHash('sha256').update(JSON.stringify([selected, captured, next, accounts])).digest('hex');
  const resume = { generationId, media, loginAccountIds: result.loginAccountIds, owner, administratorIds: result.administratorIds };
  return {
    summary, verify, resume,
    async prepare(failed: () => void | Promise<void>): Promise<MigrationActivation> {
      await verify();
      const staged = path.join(path.dirname(selector), '.' + randomUUID() + '.json');
      const provision = { ...env };
      for (const name of ['MEDIAMANAGER_INSTANCE', 'MEDIAMANAGER_STORAGE', 'MEDIAMANAGER_POSTGRES_SCHEMA']) delete provision[name];
      await publishProductionTarget(staged, next, { environment: provision });
      try {
        const digest = await privateFile(staged);
        const environment = await resolveProductionEnvironment({ ...provision, MEDIAMANAGER_TARGET: staged });
        // A failed launch can be retried after the listener or mount is
        // repaired. Keep the original rollback selection for this review.
        if (!retained) {
          const backup = await open(previous, 'wx', 0o600);
          try {
            await backup.writeFile(previousContents);
            await backup.sync();
          } finally { await backup.close(); }
          retained = true;
        }
        return {
          environment,
          async commit() {
            if (await privateFile(selector) !== selected || await privateFile(staged) !== digest ||
                await privateFile(previous) !== previousHash)
              throw new ReviewError('changed');
            await rename(staged, selector);
          },
          async cancel() {
            try { await failed(); }
            finally { await rm(staged, { force: true }); }
          },
        };
      } catch (error) {
        await rm(staged, { force: true });
        throw error;
      }
    },
  };
}
