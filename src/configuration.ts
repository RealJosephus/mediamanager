import path from 'node:path';
import { hostname } from 'node:os';
import { loadConfigurationFile, readConfigurationFile } from './core/configuration-file.js';
import { clrTrim } from './metadata/whitespace.js';
import { ServerIdentity, readServerIdentity } from './core/server-identity.js';
import { NamedConfigurationStore } from './core/named-configuration-store.js';
import type { ConfigurationValues } from './core/configuration-contract.js';

export function serverFriendlyName(configuration: { ServerName?: string | null }, fallback = hostname()) {
  return Object.hasOwn(configuration, 'ServerName') ? configuration.ServerName || hostname() : fallback;
}

function instanceSettings(root: string, configuration: ConfigurationValues | null, networkConfiguration: ConfigurationValues | null, serverId: string) {
  if (!configuration) throw new TypeError('The instance has no server configuration.');
  const configurationDirectoryPath = path.join(root, 'config');
  const programDataPath = path.join(root, 'data'), dataPath = path.join(programDataPath, 'data');
  const configuredMetadata = configuration.MetadataPath;
  if (configuredMetadata != null && typeof configuredMetadata !== 'string') throw new TypeError('MetadataPath must be a string.');
  const configuredName = configuration.ServerName;
  return { configuration, networkConfiguration, serverId, configurationDirectoryPath, programDataPath, dataPath,
    logDirectoryPath: path.join(root, 'log'),
    metadataPath: configuredMetadata == null || clrTrim(configuredMetadata) === '' ? path.join(programDataPath, 'metadata') : configuredMetadata,
    serverName: typeof configuredName === 'string' && configuredName ? configuredName : hostname() };
}

export async function readInstanceConfiguration(directory: string, { onError = () => {}, requireExistingIdentity = false }: {
  onError?: (error: unknown, detail?: unknown) => unknown;
  requireExistingIdentity?: boolean;
} = {}) {
  const root = path.resolve(directory), configurationDirectoryPath = path.join(root, 'config');
  const dataPath = path.join(root, 'data', 'data');
  const existingIdentity = requireExistingIdentity ? await readServerIdentity(dataPath) : undefined;
  const configuration = await loadConfigurationFile(path.join(configurationDirectoryPath, 'system.xml'), 'server', { onError });
  const named = new NamedConfigurationStore({ configurationDirectoryPath, onError });
  let network;
  try { network = await named.getConfiguration('network'); }
  finally { await named.close(); }
  const serverId = existingIdentity ?? await new ServerIdentity({ dataPath, onError }).getValue();
  return instanceSettings(root, configuration, network, serverId);
}

export async function inspectInstanceConfiguration(directory: string) {
  const root = path.resolve(directory), configurationDirectoryPath = path.join(root, 'config');
  const configuration = await readConfigurationFile(path.join(configurationDirectoryPath, 'system.xml'), 'server');
  const network = await readConfigurationFile(path.join(configurationDirectoryPath, 'network.xml'), 'network');
  return instanceSettings(root, configuration, network, await readServerIdentity(path.join(root, 'data', 'data')));
}
