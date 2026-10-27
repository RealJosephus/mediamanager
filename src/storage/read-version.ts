export function conditionalReadVersion(
  vfs: { capabilities(path: string): { reliableVersion?: boolean } },
  path: string,
  { version, versionReliability }: { version?: unknown; versionReliability?: unknown }
): string | null {
  if (typeof version !== 'string' || !version || versionReliability === 'weak' || versionReliability === 'unavailable') return null;
  return versionReliability === 'strong' || vfs.capabilities(path).reliableVersion === true ? version : null;
}
