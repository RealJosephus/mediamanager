import type { FallbackFonts } from '../playback/fallback-fonts.js';
import type { RouteRegistrar } from './route-contracts.js';

export function registerFallbackFontRoutes(add: RouteRegistrar, { fallbackFonts }: { fallbackFonts?: Pick<FallbackFonts, 'list' | 'file'> }) {
  if (!fallbackFonts) return;
  add('GET', '/FallbackFont/Fonts', context => fallbackFonts.list({ signal: context.signal }));
  add('GET', '/FallbackFont/Fonts/{name}', context => fallbackFonts.file(context.params.name, { signal: context.signal }));
}
