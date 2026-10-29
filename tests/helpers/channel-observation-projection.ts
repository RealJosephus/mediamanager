import { projectItemBody } from './http-body-projection.ts';
import { parseLosslessJson } from '../../src/core/json.js';

export function projectChannelPath(value: string, root: string) {
  if (typeof value !== 'string') return value;
  for (const scope of new Set([root, root.replaceAll('\\', '/')])) {
    if (value === scope || value.startsWith(scope + '/') || value.startsWith(scope + '\\')) return '<ROOT>' + value.slice(scope.length);
  }
  return value;
}

// An action carries a complete DTO result. Descriptive strings and opaque
// dictionaries are business values even when they equal an instance path.
export function projectChannelAction<Action>(action: Action, root: string) {
  if (!action || typeof action !== 'object' || !Object.hasOwn(action, 'value')) return action;
  return { ...action, value: projectItemBody(Reflect.get(action, 'value'), { date: value => value, path: value => projectChannelPath(value, root) }) };
}

// Persisted/warm observations are the producer's explicit entity subset;
// their lowercase `type` records the runtime type, rather than a DTO role.
export function projectChannelEntitySummaries<Row extends { Path?: unknown }>(rows: readonly Row[], root: string) {
  return rows.map((row) => typeof row?.Path === 'string' ? { ...row, Path: projectChannelPath(row.Path, root) } : row);
}

export function projectChannelCacheFiles(files: Array<{ text: string; path: unknown }>) {
  return files.map((file) => {
    let value: ReturnType<typeof parseLosslessJson>;
    try { value = parseLosslessJson(file.text); } catch { value = file.text; }
    return { path: file.path, value };
  });
}
