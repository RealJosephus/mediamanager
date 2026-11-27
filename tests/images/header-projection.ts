// Preserve the full header values. Only normalize unambiguous supported directives.
export function imageHeaderProjection(headers: Readonly<Record<string, unknown>>) {
  const result = { ...headers }, cache = result['cache-control'];
  if (typeof cache === 'string') {
    const names = new Set<string>();
    const known = new Set(['public', 'private', 'no-cache', 'no-store', 'must-revalidate', 'immutable', 'max-age']);
    const parsed = cache.split(',').map(directive => {
      const match = /^([\w-]+)(?:\s*=\s*(\d+))?$/u.exec(directive.trim());
      if (!match) return null;
      const name = match[1].toLowerCase(), value = match[2] ?? null;
      if (!known.has(name) || names.has(name) || (name === 'max-age') !== (value !== null)) return null;
      names.add(name);
      return [name, value] as const;
    });
    if (parsed.every(value => value !== null) && !(names.has('public') && names.has('private'))) {
      result['cache-control'] = parsed.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    }
  }
  const disposition = result['content-disposition'];
  if (typeof disposition === 'string' && /^\s*attachment\s*$/iu.test(disposition)) result['content-disposition'] = 'attachment';
  return result;
}
