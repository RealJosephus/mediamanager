import { readFile } from 'node:fs/promises';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { failureProperty } from '@mediamanager/plugin-sdk/core/operation-failure';
import type { PluginActivationContext } from '@mediamanager/plugin-sdk/plugin-context';
import { createExternalLinksPlugin, defaultServer } from './providers.js';

function server(value: unknown): string {
  if (typeof value !== 'string' || !/^https?:\/\/[^/\\@?#\s]+(?:\/[^\\?#\s]*)?$/iu.test(value)) {
    throw new TypeError('Expected an HTTP or HTTPS MusicBrainz base URL.');
  }
  const url = new URL(value);
  if (!url.hostname || url.username || url.password) throw new TypeError('Expected a MusicBrainz server without credentials.');
  return value.replace(/\/+$/u, '');
}

export function validateConfiguration(input: unknown) {
  const value = failureProperty(input, 'MusicBrainzServer');
  if (value !== undefined && value !== '') server(value);
}

export async function nativeServer(filename: string | null | undefined, onError: (error: unknown) => unknown) {
  if (!filename) return defaultServer;
  try {
    const xml = await readFile(filename, 'utf8');
    if (/<!DOCTYPE/i.test(xml) || XMLValidator.validate(xml) !== true) throw new Error('Invalid native MusicBrainz configuration XML.');
    const parsed: unknown = new XMLParser({ parseTagValue: false, trimValues: false }).parse(xml);
    const node = failureProperty(parsed, 'PluginConfiguration');
    if (node == null) throw new Error('Missing native MusicBrainz configuration root.');
    const value = failureProperty(node, 'Server');
    return value == null ? defaultServer : server(value);
  } catch (error) {
    if (failureProperty(error, 'code') !== 'ENOENT') onError(error);
    return defaultServer;
  }
}

export async function activate(context: PluginActivationContext) {
  const input = context.getConfiguration();
  validateConfiguration(input);
  const override = failureProperty(input, 'MusicBrainzServer');
  const base = override ? server(override) : await nativeServer(
    context.readLegacyPluginConfiguration?.('Jellyfin.Plugin.MusicBrainz.xml'), context.logger.error);
  await context.register('metadata', createExternalLinksPlugin(base));
  return { configuration: { MusicBrainzServer: base } };
}
