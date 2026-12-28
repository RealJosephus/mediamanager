import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { inspectInstanceConfiguration } from '../../src/configuration.js';
import { directory, fileHash, inside } from '../../src/migration/emby/files.js';
import { canonicalProductionTarget, publishProductionTarget, resolveProductionEnvironment } from '../../src/production-target.js';
import type { ProductionEnvironment } from '../../src/production-target.js';
import type { MigrationActivation } from '../../src/http/migration-routes.js';
import { ReviewError } from './migration-plan.ts';

type Destination = { output: string; storage?: string; verified: boolean; ready?: boolean; schema?: string };

async function privateFile(file: string) {
  if (!(await lstat(file)).isFile() || await realpath(file) !== file) throw new ReviewError('changed');
  return fileHash(file);
}

/** Only an automatically managed installation may change its own selector.
 * All paths come from the completed job. No selector is accepted over HTTP. */
export async function planActivation(selector: string, env: ProductionEnvironment, result: Destination, workspace: string) {
  if (!result.verified || result.ready === false || !result.schema) return;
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
  const network = settings.networkConfiguration;
  if (!network || !Number.isInteger(network.InternalHttpPort) || !network.InternalHttpPort) return;
  const previous = path.join(path.dirname(selector), 'previous-' + randomUUID() + '.json');
  const summary = { previous, serverId: settings.serverId, serverName: settings.serverName,
    httpPort: network.InternalHttpPort, httpsPort: network.EnableHttps ? network.InternalHttpsPort : undefined,
    remote: network.EnableRemoteAccess !== false, baseUrl: network.BaseUrl || '' };
  return {
    summary,
    async prepare(failed: () => void): Promise<MigrationActivation> {
      if (await privateFile(selector) !== selected || (await generation()).some((hash, i) => hash !== captured[i]))
        throw new ReviewError('changed');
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
