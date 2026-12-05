import { nativeGuid } from '../../users/native.js';
import { systemRootTypes } from './format.js';
import { getNewItemId } from '../../core/identity.js';
import type { ExchangeReport, ExchangeRow, ExchangeRows } from './exchange-contracts.js';
import path from 'node:path';

type IdentityAliases = Record<string, string>;
const identityGroups = ['items', 'users'] as const;
export type IdentityMap = Record<(typeof identityGroups)[number], IdentityAliases>;

const rowRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
function identityList(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new TypeError('Expected an exchange identity list');
  return value;
}
const mappedIdentity = (value: unknown, aliases: IdentityAliases) =>
  typeof value === 'string' ? aliases[value] ?? value : value;

export function readIdentityMap(value: unknown = {}): IdentityMap {
  if (
    !rowRecord(value) ||
    Object.keys(value).some((k) => !['items', 'users'].includes(k))
  )
    throw new Error('Invalid identity mapping');
  const result: IdentityMap = { items: {}, users: {} };
  for (const group of identityGroups) {
    const entries = value[group] ?? {};
    if (!rowRecord(entries))
      throw new Error('Expected a GUID mapping for ' + group);
    const pairs = Object.entries(entries).map(([a, b]): [string, string] => [nativeGuid(a), nativeGuid(b)]);
    if (
      new Set(pairs.map(([id]) => id)).size !== pairs.length ||
      new Set(pairs.map(([, id]) => id)).size !== pairs.length
    )
      throw new Error('Identity map must be one-to-one');
    result[group] = Object.fromEntries(pairs);
  }
  return result;
}
export function activeSystemRoots(rows: ExchangeRows, report: ExchangeReport) {
  const result = new Map(rows),
    references = new Map<unknown, number>();
  for (const [key, r] of rows) {
    if (!key.startsWith('item/')) continue;
    for (const id of [r.ParentId, ...identityList(r.Members), ...identityList(r.PhysicalFolders ?? [])])
      if (id) references.set(id, 1 + (references.get(id) ?? 0));
  }
  for (const type of systemRootTypes) {
    const candidates = [...rows].filter(([key, r]) => key.startsWith('item/') && r.type === type);
    if (candidates.length < 2) continue;
    const live = candidates.filter(([key]) => references.has(key.slice(5)));
    if (live.length !== 1) throw new Error('Ambiguous active system roots for ' + type);
    for (const [key] of candidates) {
      if (key === live[0][0]) continue;
      result.delete(key);
      report('origin-only', 'item', key.slice(5), 'system root', 'detached duplicate root');
    }
  }
  return result;
}
export function alignIdentities(source: ExchangeRows, target: ExchangeRows, previous?: IdentityMap,
  explicit?: Partial<IdentityMap>, freshManager?: string | false) {
  const map: IdentityMap = { items: {}, users: {} };
  for (const group of identityGroups) {
    for (const [a, b] of Object.entries(previous?.[group] ?? {})) map[group][b] = a;
    Object.assign(map[group], explicit?.[group]);
  }
  for (const type of systemRootTypes) {
    const ids = (rows: ExchangeRows) =>
      [...rows]
        .filter(([key, row]) => key.startsWith('item/') && row.type === type)
        .map(([key]) => key.slice(5));
    const a = ids(source),
      b = ids(target);
    if (freshManager && a.length === 1 && !b.length && !map.items[a[0]]) {
      const programDataPath = path.join(freshManager, 'data');
      const location = path.join(programDataPath, 'root', type === systemRootTypes[0] ? '' : 'default');
      map.items[a[0]] = nativeGuid(getNewItemId(location, type, { programDataPath }));
    }
    if (a.length === 1 && b.length === 1 && a[0] !== b[0] && !map.items[a[0]]) map.items[a[0]] = b[0];
  }
  return readIdentityMap(map);
}
export function translatedKey(key: string, map: IdentityMap) {
  const [kind, id, user] = key.split('/');
  if (kind === 'user') return 'user/' + (map.users[id] ?? id);
  const item = map.items[id] ?? id;
  return kind === 'item' ? 'item/' + item : [kind, item, map.users[user] ?? user].join('/');
}
export function translatedRows(rows: ExchangeRows, map: IdentityMap, target: ExchangeRows, initialize: boolean): ExchangeRows {
  if (!Object.keys(map.items).length && !Object.keys(map.users).length) return rows;
  const mapped = new Map<string, ExchangeRow>();
  for (const [key, value] of rows) {
    const [kind, id] = key.split('/');
    const k = translatedKey(key, map);
    let record = value;
    if (kind === 'item') {
      record = {
        ...value,
        ParentId: mappedIdentity(value.ParentId, map.items),
        SeriesId: mappedIdentity(value.SeriesId, map.items),
        Members: identityList(value.Members).map(child => mappedIdentity(child, map.items)),
        People: identityList(value.People).map(person => {
          if (!rowRecord(person)) throw new TypeError('Expected an exchange credit');
          return { ...person, Id: mappedIdentity(person.Id, map.items) };
        }),
        ...(value.PhysicalFolders
          ? { PhysicalFolders: identityList(value.PhysicalFolders).map(child => mappedIdentity(child, map.items)) }
          : {}),
      };
      if (initialize && map.items[id] && typeof value.type === 'string' && systemRootTypes.includes(value.type)) {
        record = target.get(k) ?? record;
      }
    } else if (kind === 'user') {
      const existing = target.get(k);
      if (initialize && map.users[id] && existing) record = { ...value, Username: existing.Username };
    }
    if (mapped.has(k)) throw new Error('Mapped identities collide: ' + k);
    mapped.set(k, record);
  }
  return mapped;
}
