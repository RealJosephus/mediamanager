import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { decodeConfigurationXml } from '../../core/configuration-xml.js';
import { failureProperty } from '../../core/operation-failure.js';
import { readXml } from '../../core/xml.js';
import { permissionNames } from '../../users/native.js';
import { subtitlePermissions, type SubtitlePermissions } from '../../users/subtitle-permissions.js';
import { fromBlob, statement } from './format.js';
import type { ExchangeReport } from './exchange-contracts.js';

export const configName = (name: unknown): name is string => typeof name === 'string' && name.length > 0 && !/[/\\:*?"<>|\u0000-\u001f]/u.test(name) &&
  !['.', '..'].includes(name) && !/[. ]$/u.test(name);

const fields = ['IsAdministrator', 'EnableSubtitleDownloading', 'EnableSubtitleManagement'] as const;
type Policy = Partial<Record<typeof fields[number], boolean>>;

function policyDirectory(account: unknown, guid: unknown): string {
  const byId = failureProperty(account, 'UsesIdForConfigurationPath');
  if (byId != null && typeof byId !== 'boolean') throw Error('Invalid path mode');
  const directory = byId ? fromBlob(guid).replaceAll('-', '').toLowerCase() : failureProperty(account, 'Name');
  if (!configName(directory)) throw Error('Invalid account path');
  return directory;
}

// A legacy login can also be the compact GUID of another account.
export function ambiguousPolicyDirectories(users: Iterable<unknown>) {
  const seen = new Set<string>(), ambiguous = new Set<string>();
  for (const row of users) {
    try {
      const account: unknown = JSON.parse(String(failureProperty(row, 'data')));
      const name = policyDirectory(account, failureProperty(row, 'guid')).normalize().toUpperCase();
      if (seen.has(name)) ambiguous.add(name);
      seen.add(name);
    } catch { /* Invalid directories are reported on import of the affected account. */ }
  }
  return ambiguous;
}

async function filePolicy(root: string, directory: string): Promise<Policy | undefined> {
  let file = root;
  const target = path.join(root, 'config', 'users', directory, 'policy.xml');
  for (const name of ['config', 'users', directory, 'policy.xml']) {
    file = path.join(file, name);
    const info = await lstat(file).catch(error => {
      if (failureProperty(error, 'code') !== 'ENOENT') throw error;
    });
    if (!info) return;
    if (info.isSymbolicLink() || (file === target
      ? !info.isFile() || info.size > 4 * 1024 * 1024 : !info.isDirectory())) throw Error('Invalid policy path');
  }
  const xml = readXml(decodeConfigurationXml(await readFile(file)));
  if (xml.name !== 'UserPolicy') throw Error('Invalid policy document');
  const policy: Policy = {};
  for (const field of fields) {
    const nodes = xml.children.filter(child => child.name === field);
    if (!nodes.length) continue;
    const node = nodes[0]!, value = node.text.trim();
    if (nodes.length !== 1 || node.children.length || !/^(?:true|false|1|0)$/.test(value)) throw Error('Invalid policy flag');
    policy[field] = value === 'true' || value === '1';
  }
  return policy;
}

/** Read the stopped source before aliasing its ID or changing its login.
 * Emby's management switch is removal, never permission to upload. */
export async function importedSubtitlePolicy(root: string | undefined, account: unknown, guid: unknown, id: string,
  report: ExchangeReport, ambiguous: ReadonlySet<string>): Promise<SubtitlePermissions> {
  const denied = { download: false, remove: false };
  try {
    const directory = policyDirectory(account, guid);
    if (ambiguous.has(directory.normalize().toUpperCase())) throw Error('Ambiguous account path');
    const policy = (root ? await filePolicy(root, directory) : undefined) ?? failureProperty(account, 'Policy');
    if (policy == null) return denied;
    if (typeof policy !== 'object' || Array.isArray(policy) ||
      fields.some(key => failureProperty(policy, key) !== undefined && typeof failureProperty(policy, key) !== 'boolean'))
      throw Error('Invalid policy');
    if (failureProperty(policy, 'IsAdministrator') === true) return denied;
    return { download: failureProperty(policy, 'EnableSubtitleDownloading') === true,
      remove: failureProperty(policy, 'EnableSubtitleManagement') === true };
  } catch {
    report('requires-action', 'user', id, 'subtitle permissions', 'review the retained source policy before granting subtitle access');
    return denied;
  }
}

export function exportedSubtitlePolicy(database: Pick<DatabaseSync, 'prepare'>, userId: string): SubtitlePermissions {
  const rows = statement(database, 'SELECT Kind, Value FROM Permissions WHERE UserId=?').all(userId)
    .map(row => ({ Kind: Number(row.Kind), Value: row.Value === 1n }));
  const grants = subtitlePermissions(rows);
  if (rows.some(row => row.Kind === permissionNames.indexOf('EnableSubtitleManagement') && row.Value)) grants.download = true;
  return grants;
}
