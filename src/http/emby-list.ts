import { BindingError, integerValue, queryValue, type QueryValues } from './binding.js';

export function embyListOptions(query: QueryValues) {
  const startIndex = integerValue(queryValue(query, 'startIndex'), 'startIndex', 0);
  const limit = integerValue(queryValue(query, 'limit'), 'limit');
  if (startIndex < 0) throw new BindingError('startIndex', 'The start index must be non-negative.');
  if (limit != null && limit < 0) throw new BindingError('limit', 'The limit must be non-negative.');
  return { startIndex, limit, searchTerm: queryValue(query, 'searchTerm')?.trim(),
    sortBy: queryValue(query, 'sortBy')?.split(',')[0].toLowerCase(),
    descending: queryValue(query, 'sortOrder')?.split(',')[0].toLowerCase() === 'descending' };
}

// Virtual folders and logs are already enumerated from the filesystem by their owners.
export function embyFilePage<Item extends { Name: string; DateCreated?: unknown; DateModified?: unknown }>(query: QueryValues, items: Item[]) {
  const { startIndex, limit, searchTerm, sortBy, descending } = embyListOptions(query);
  const found = searchTerm ? items.filter(item => item.Name.toLowerCase().includes(searchTerm.toLowerCase())) : [...items];
  if (sortBy) {
    const key = sortBy === 'datemodified' ? 'DateModified' : sortBy === 'datecreated' ? 'DateCreated' : 'Name';
    const value = (item: Item) => String(item[key] ?? item.Name);
    found.sort((a, b) => (descending ? -1 : 1) * value(a).localeCompare(value(b)));
  }
  return { Items: found.slice(startIndex, limit == null ? undefined : startIndex + limit), TotalRecordCount: found.length };
}
