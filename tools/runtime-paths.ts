// Production source paths are repository-relative and use forward slashes.
const runtimeSource = /^(?:src|packages\/plugin-sdk|plugins)\/(?:[^/]+\/)*[^/]+\.(?:[cm]?ts|tsx)$/u;

export function runtimePath(source: string) {
  if (!runtimeSource.test(source) || /\.d\.[cm]?ts$/u.test(source)
    || /[\\:\0]/u.test(source) || source.split('/').some(part => part === '.' || part === '..' || part === 'node_modules')) return undefined;
  return source.replace(/\.([cm]?)tsx?$/u, '.$1js');
}

export function withRuntimePaths(filenames: readonly string[]) {
  return [...new Set([...filenames, ...filenames.map(runtimePath).filter(value => value !== undefined)])];
}
