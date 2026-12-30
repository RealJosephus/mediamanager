import { CatalogOverlay, catalogMap, type CatalogStore } from './catalog-store.js';
import { nativeGuid } from '../../users/native.js';
import { systemRootTypes } from './format.js';
import { getNewItemId } from '../../core/identity.js';
import type { ExchangeReport, ExchangeRow, ExchangeRows } from './exchange-contracts.js';
import path from 'node:path';
import { identityGroups, readIdentityMap, type IdentityMap } from './identity-map.js';

const rowRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
function identityList(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new TypeError('Expected an exchange identity list');
  return value;
}
const mappedIdentity = (value: unknown, aliases: IdentityMap['items']) =>
  typeof value === 'string' ? aliases[value] ?? value : value;

function rootsByType(rows: ExchangeRows) {
  const groups = new Map<string, string[]>();
  for (const [key, row] of rows) {
    if (!key.startsWith('item/') || typeof row.type !== 'string' || !systemRootTypes.includes(row.type)) continue;
    const ids = groups.get(row.type) ?? [];
    ids.push(key.slice(5));
    groups.set(row.type, ids);
  }
  return groups;
}

export function activeSystemRoots(rows: ExchangeRows, report: ExchangeReport, store?: CatalogStore): ExchangeRows {
  const duplicates = [...rootsByType(rows)].filter(([, ids]) => ids.length > 1);
  if (!duplicates.length) return rows;
  const candidates = new Set(duplicates.flatMap(([, ids]) => ids)), references = new Set<string>();
  for (const [key, row] of rows) {
    if (!key.startsWith('item/')) continue;
    for (const id of [row.ParentId, ...identityList(row.Members), ...identityList(row.PhysicalFolders ?? [])])
      if (typeof id === 'string' && candidates.has(id)) references.add(id);
  }
  const result = new CatalogOverlay(rows, store);
  for (const [type, ids] of duplicates) {
    const live = ids.filter(id => references.has(id));
    if (live.length !== 1) throw new Error('Ambiguous active system roots for ' + type);
    for (const id of ids) {
      if (id === live[0]) continue;
      result.delete('item/' + id);
      report('origin-only', 'item', id, 'system root', 'detached duplicate root');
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
  const sourceRoots = rootsByType(source), targetRoots = rootsByType(target);
  for (const type of systemRootTypes) {
    const a = sourceRoots.get(type) ?? [], b = targetRoots.get(type) ?? [];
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
// An item's links are derived from the same correspondence as its key.
// Preserve the shape of sparse rows (including absent and null fields).
export function translatedLinks(value: ExchangeRow, map: IdentityMap): ExchangeRow {
  let result = value;
  const change = (field: string, next: unknown) => {
    if (result === value) result = { ...value };
    result[field] = next;
  };
  for (const field of ['ParentId', 'SeriesId']) {
    const next = mappedIdentity(value[field], map.items);
    if (next !== value[field]) change(field, next);
  }
  for (const field of ['Members', 'PhysicalFolders', 'People']) {
    if (value[field] == null) continue;
    const list = identityList(value[field]);
    let updated: unknown[] | undefined;
    for (const [index, item] of list.entries()) {
      let next = mappedIdentity(item, map.items);
      if (field === 'People') {
        if (!rowRecord(item)) throw new TypeError('Expected an exchange credit');
        const id = mappedIdentity(item.Id, map.items);
        if (id !== item.Id) next = { ...item, Id: id };
      }
      if (next !== item) (updated ??= [...list])[index] = next;
    }
    if (updated) change(field, updated);
  }
  return result;
}

export function translatedRows(rows: ExchangeRows, map: IdentityMap, target: ExchangeRows, initialize: boolean, store?: CatalogStore): ExchangeRows {
  if (!Object.keys(map.items).length && !Object.keys(map.users).length) return rows;
  const mapped = catalogMap<string, ExchangeRow>(store);
  for (const [key, value] of rows) {
    const [kind, id] = key.split('/');
    const k = translatedKey(key, map);
    let record = value;
    if (kind === 'item') {
      identityList(value.Members);
      identityList(value.People);
      record = translatedLinks(value, map);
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
