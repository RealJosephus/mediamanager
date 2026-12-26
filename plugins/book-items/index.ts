import type { PluginActivationContext, PluginItemResolver, PluginResolvedItem, PluginResolverEntry } from '@mediamanager/plugin-sdk/plugin-context';
import { clrTrim } from '@mediamanager/plugin-sdk/metadata/whitespace';
import { nativeFileNameWithoutExtension } from '@mediamanager/plugin-sdk/library/native-path';

const bookExtensions = new Set(['.azw', '.azw3', '.cb7', '.cbr', '.cbt', '.cbz', '.epub', '.mobi', '.pdf']);

const bookPatterns = Object.freeze([
  /^(?<seriesName>.+?)(?:\s\((?<seriesYear>[0-9]{4})\))?\s#(?<index>[0-9]+)(?:\.0)?(?:\s\(of\s(?<count>[0-9]+)\))?(?:\s\((?<year>[0-9]{4})\))?$/u,
  /^(?<name>.+?)\s\((?<seriesName>.+?),\s#(?<index>[0-9]+)\)(?:\.0)?(?:\s\((?<year>[0-9]{4})\))?$/u,
  /^(?<index>[0-9]+)(?:\.0)?\s-\s(?<name>.+?)(?:\s\((?<year>[0-9]{4})\))?$/u,
  /(?<name>.*)\((?<year>[0-9]{4})\)/u,
  /(?<name>.*)/u
]);
const comicPattern = /^(?<name>.+?)(?:\sv(?<volume>[0-9]+))?(?:\sc(?<chapter>[0-9]+))?$/u;

function int32(value: string | null | undefined) {
  if (value == null) return null;
  const result = Number(value);
  return Number.isInteger(result) && result >= -2147483648 && result <= 2147483647 ? result : null;
}

/** Frozen BookFileNameParser projection used by the production Book resolver. */
export function parseBookFileName(value: string | null | undefined) {
  if (value == null) return Object.freeze({ name: null, seriesName: null, index: null, parentIndex: null, year: null });
  for (const pattern of bookPatterns) {
    const match = pattern.exec(value);
    if (!match) continue;
    const groups = match.groups ?? {};
    const name = groups.name == null ? null : clrTrim(groups.name);
    const comic = name == null ? null : comicPattern.exec(name);
    const parentIndex = int32(comic?.groups?.volume);
    const chapter = int32(comic?.groups?.chapter);
    return Object.freeze({
      name,
      seriesName: groups.seriesName == null ? null : clrTrim(groups.seriesName),
      index: int32(groups.index) ?? chapter,
      parentIndex,
      year: int32(groups.year)
    });
  }
  throw new Error('The terminal book filename pattern must always match.');
}

function extension(name: string | null | undefined) {
  const index = String(name).lastIndexOf('.');
  return index > 0 ? String(name).slice(index).toLowerCase() : '';
}

function isBook(entry: PluginResolverEntry) {
  return bookExtensions.has(extension(entry.name));
}

function book(primary: PluginResolverEntry, itemSource?: PluginResolverEntry): PluginResolvedItem {
  const name = itemSource ? primary.name : nativeFileNameWithoutExtension(primary.name);
  const parsed = parseBookFileName(name);
  return {
    type: 'Book', primary, ...(itemSource && { itemSource }), mixed: !itemSource,
    name: parsed.name || name, seriesName: parsed.seriesName ?? (itemSource ? '' : primary.directoryName),
    ...(parsed.index == null ? {} : { indexNumber: parsed.index }),
    ...(parsed.parentIndex == null ? {} : { parentIndexNumber: parsed.parentIndex }),
    ...(parsed.year == null ? {} : { productionYear: parsed.year })
  };
}

export const bookItems: PluginItemResolver = {
  id: 'books', priority: 10, types: ['Book'], collections: ['books'],
  resolveFile({ candidate }) {
    return isBook(candidate) ? book(candidate) : null;
  },
  async resolveDirectory({ candidate, children }) {
    const snapshot = await children(candidate);
    if (!snapshot.complete) return { withhold: true };
    const books = snapshot.entries.filter(isBook);
    return books.length === 1 ? book(candidate, books[0]) : null;
  }
};

export async function activate(context: PluginActivationContext) {
  await context.register('itemResolver', bookItems);
}
