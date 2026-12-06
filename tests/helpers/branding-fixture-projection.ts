import { dateTicks } from '../../src/library/records.js';
import { projectProblemTrace } from './http-body-projection.ts';

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const statePath = (value: unknown, root: string) => {
  if (typeof value !== 'string') return value;
  if (value === root) return '{state}';
  return value.startsWith(root + '/') || value.startsWith(root + '\\')
    ? '{state}/' + value.slice(root.length + 1).replaceAll('\\', '/') : value;
};
const options = (value: unknown, root: string, location = 'SplashscreenLocation') => !object(value) || !Object.hasOwn(value, location) ? value
  : { ...value, [location]: statePath(value[location], root) };

export function projectBrandingHttpBody(value: unknown, { status, route, root, camel = false }: { status: number; route: string; root: string; camel?: boolean }) {
  if (status >= 400) return projectProblemTrace(value, status);
  const pathname = route.split('?')[0].replace(/^\/(?:emby|mediabrowser)(?=\/|$)/iu, '').toLowerCase();
  return ['/branding/configuration', '/system/configuration/branding'].includes(pathname)
    ? options(value, root, camel ? 'splashscreenLocation' : 'SplashscreenLocation') : value;
}

// This is the fixture's declared state/callback summary. Text options, file
// bytes, unknown callbacks and arbitrary dictionaries remain literal.
interface BrandingCall { phase?: unknown; options?: unknown; dateModified?: unknown; path?: unknown }
export function projectBrandingFixtureState<Call extends BrandingCall, State extends { live: unknown; disk: unknown; calls: readonly Call[] }>(value: State, root: string) {
  return { ...value, live: options(value.live, root), disk: options(value.disk, root),
    calls: value.calls.map(call => {
      if (call.phase === 'configuration-updating' || call.phase === 'configuration-updated') return { ...call, options: options(call.options, root) };
      if (call.phase !== 'image') return call;
      return { ...call,
        ...(Object.hasOwn(call, 'path') ? { path: statePath(call.path, root) } : {}),
        ...(Object.hasOwn(call, 'dateModified') ? { dateModified: String(dateTicks(call.dateModified)) } : {}) };
    }) };
}
