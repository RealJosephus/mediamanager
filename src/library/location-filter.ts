import type { PostgresItemQuery } from '../database/postgres-item-query-contracts.js';

const isVirtual = (value: string | number) => value === 2 || value === '2' || String(value).toLowerCase() === 'virtual';

// ItemsController maps location lists to a nullable IsVirtualItem. A partial
// inclusion takes precedence over an exclusion. The repository alone falls
// back to IsMissing when the controller did not set IsVirtualItem.
export function locationFilter(query: Pick<PostgresItemQuery, 'locationtypes' | 'excludelocationtypes'>) {
  const included = query.locationtypes;
  if (included?.length && included.length < 4) return included.some(isVirtual);
  if (query.excludelocationtypes?.some(isVirtual)) return false;
  return undefined;
}
