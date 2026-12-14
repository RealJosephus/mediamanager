import { isDeepStrictEqual } from 'node:util';
import { BindingError, httpError } from './binding.js';
import { bindServerConfiguration, serverConfigurationDto, serverConfigurationFields } from './server-configuration-binding.js';
import { namedConfigurationBody, namedConfigurationDto } from './named-configuration-binding.js';
import type { ConfigurationValues } from '../core/configuration-contract.js';
import type { NamedConfigurationStore } from '../core/named-configuration-store.js';
import type { ServerConfigurationStore } from '../core/server-configuration-store.js';

type Settings = {
  configuration: Readonly<ConfigurationValues>;
  configurationStore?: Pick<ServerConfigurationStore, 'replaceConfiguration'>;
  namedConfiguration?: Pick<NamedConfigurationStore, 'getConfiguration' | 'saveConfiguration'>;
};

// Only fields with a corresponding network.xml setting are shared. Never echo the certificate secret.
const aliases: Readonly<Record<string, string>> = {
  HttpServerPortNumber: 'InternalHttpPort', HttpsPortNumber: 'InternalHttpsPort',
  PublicPort: 'PublicHttpPort', PublicHttpsPort: 'PublicHttpsPort',
  LocalNetworkAddresses: 'LocalNetworkAddresses', LocalNetworkSubnets: 'LocalNetworkSubnets',
  EnableRemoteAccess: 'EnableRemoteAccess', RemoteIPFilter: 'RemoteIPFilter',
  IsRemoteIPFilterBlacklist: 'IsRemoteIPFilterBlacklist', EnableHttps: 'EnableHttps',
  RequireHttps: 'RequireHttps', CertificatePath: 'CertificatePath', EnableUPnP: 'EnableUPnP',
};
const defaults: Record<string, unknown> = {
  IsBehindProxy: false, DisableOutgoingIPv6: false, WanDdns: '', ProxyHeaderMode: 'AllAddresses', SimultaneousStreamLimit: '0',
};
const fields = new Map([...serverConfigurationFields, ...Object.keys(aliases), ...Object.keys(defaults), 'CertificatePassword']
  .map(name => [name.toLowerCase(), name] as const));
const networkBody = namedConfigurationBody('network');

export async function embyConfiguration(services: Settings) {
  const server = serverConfigurationDto(services.configuration);
  const network = await services.namedConfiguration?.getConfiguration('network');
  if (!network) return server;
  for (const [name, key] of Object.entries(aliases)) server[name] = network[key];
  return server;
}

export async function saveEmbyConfiguration(services: Settings, body: unknown, partial: boolean) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BindingError('', 'A configuration object is required.');
  const { configurationStore, namedConfiguration } = services;
  const previous = serverConfigurationDto(services.configuration);
  const server = { ...previous }, patch: ConfigurationValues = {};
  for (const [raw, value] of Object.entries(body)) {
    const name = fields.get(raw.toLowerCase());
    if (!name) {
      if (partial) throw new BindingError(raw, 'Unsupported configuration field.');
      continue;
    }
    if (Object.hasOwn(aliases, name)) {
      patch[aliases[name]] = name === 'CertificatePath' && value === null ? '' : value;
    } else if (name === 'CertificatePassword') {
      // The Web form sends null when the operator leaves the masked field alone.
      if (value != null && value !== '') patch.CertificatePassword = value;
    } else if (Object.hasOwn(defaults, name)) {
      if (value !== defaults[name] && !(name === 'SimultaneousStreamLimit' && value === 0)) {
        throw new BindingError(name, 'This server does not support the requested setting.');
      }
    } else server[name] = value;
  }
  // Validate both models before either owner sees a write. Retain all unexposed network fields.
  const next = bindServerConfiguration(server);
  const saveServer = !isDeepStrictEqual(serverConfigurationDto(next), previous);
  if (saveServer && !configurationStore) throw httpError(503, 'Server configuration persistence is unavailable.');
  const oldNetwork = Object.keys(patch).length ? await namedConfiguration?.getConfiguration('network') : null;
  if (Object.keys(patch).length && !oldNetwork) throw httpError(503, 'Network configuration persistence is unavailable.');
  const network = oldNetwork && networkBody.bindBody({ ...namedConfigurationDto('network', oldNetwork), ...patch });
  if (network && oldNetwork) {
    for (const key of ['InternalHttpPort', 'InternalHttpsPort', 'PublicHttpPort', 'PublicHttpsPort']) {
      if (network[key] !== oldNetwork[key] && (Number(network[key]) < 1 || Number(network[key]) > 65535)) {
        throw new BindingError(key, 'The port must be between 1 and 65535.');
      }
    }
  }
  const saveNetwork = network && oldNetwork && !isDeepStrictEqual(namedConfigurationDto('network', network), namedConfigurationDto('network', oldNetwork));
  let writingNetwork = false;
  try {
    if (saveServer) await configurationStore!.replaceConfiguration(next);
    if (saveNetwork && network) {
      writingNetwork = true;
      await namedConfiguration!.saveConfiguration('network', network);
    }
  } catch (error) {
    // Both stores can update their in-memory view before a failed filesystem write.
    const restore = [];
    if (writingNetwork && oldNetwork) restore.push(namedConfiguration!.saveConfiguration('network', oldNetwork));
    if (saveServer && (writingNetwork || !isDeepStrictEqual(serverConfigurationDto(services.configuration), previous))) {
      restore.push(configurationStore!.replaceConfiguration(bindServerConfiguration(previous)));
    }
    const failures = (await Promise.allSettled(restore)).filter(result => result.status === 'rejected');
    if (failures.length) throw new AggregateError([error, ...failures.map(result => result.reason)], 'Configuration restoration failed.');
    throw error;
  }
}
