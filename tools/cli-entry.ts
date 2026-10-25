import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Node 24.2 can load a TypeScript entry through the CommonJS type-stripping path. */
export function isCliEntry(meta: ImportMeta): boolean {
  if (meta.main) return true;
  const entry = process.argv[1];
  if (!entry || entry === '-' || process.execArgv.some(arg => /^-(?:e|p)$|^--(?:eval|print)(?:=|$)/u.test(arg))) return false;
  if (meta.url === pathToFileURL(entry).href) return true;
  try { return meta.url === pathToFileURL(realpathSync(entry)).href; }
  catch { return false; }
}
