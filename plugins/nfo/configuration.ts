import { defaultConfiguration } from '@mediamanager/plugin-sdk/core/configuration-xml';

export type ReadNfoConfiguration = () => Readonly<Record<string, unknown>>;
export const defaultNfoConfiguration: ReadNfoConfiguration = () => defaultConfiguration('xbmcmetadata');

export function nfoReleaseDateFormat(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('The NFO release date format must be a string.');
  return value;
}

export function configuredNfoUserId(value: unknown): string {
  if (value == null) return '';
  if (typeof value !== 'string') throw new TypeError('The NFO user identifier must be a string.');
  return value;
}
