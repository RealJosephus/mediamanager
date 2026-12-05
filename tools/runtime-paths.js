// Production source paths are repository-relative and use forward slashes.
const runtimeSource = /^(?:src|packages\/plugin-sdk|plugins\/[^/]+)\/(?:[^/]+\/)*[^/]+\.ts$/u;

export function runtimePath(source) {
  if (!runtimeSource.test(source) || source.endsWith('.d.ts')
    || /[\\:\0]/u.test(source) || source.split('/').some(part => part === '.' || part === '..' || part === 'node_modules')) return undefined;
  return source.slice(0, -3) + '.js';
}

export function withRuntimePaths(filenames) {
  return [...new Set([...filenames, ...filenames.map(runtimePath).filter(Boolean)])];
}
