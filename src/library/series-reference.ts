export interface SeriesReferenceItem<Series = unknown> {
  NativeType?: string | null;
  Type?: string | null;
  SeriesId?: string | null;
  ParentId?: string | null;
  Series?: Series | null;
}
type SeriesReference<Item> = { resolved: true; value: Item | null }
  | { resolved: false; explicit: true; id: string }
  | { resolved: false; explicit: false; id: string | null | undefined };
const type = (item: SeriesReferenceItem | null | undefined) => String(item?.NativeType ?? item?.Type ?? '').split('.').at(-1);
const key = (value: unknown) => String(value ?? '').replaceAll('-', '').toLowerCase();
const nonempty = (value: string | null | undefined): value is string =>
  value != null && key(value) !== '' && key(value) !== '00000000000000000000000000000000';
const asSeries = <Item extends SeriesReferenceItem>(item: Item | null | undefined) =>
  item != null && type(item) === 'Series' ? item : null;

function reference<Item extends SeriesReferenceItem>(item: SeriesReferenceItem<Item>): SeriesReference<Item> {
  const itemType = type(item);
  if (itemType !== 'Episode' && itemType !== 'Season') return { resolved: true, value: null };
  // Domain callers can pass an already evaluated getter, including its null result.
  if (Object.hasOwn(item, 'Series')) return { resolved: true, value: asSeries(item.Series) };
  const seriesId = item.SeriesId;
  if (nonempty(seriesId)) return { resolved: false, explicit: true, id: seriesId };
  return { resolved: false, explicit: false, id: item.ParentId };
}

export function resolveSeries<Item extends SeriesReferenceItem>(item: SeriesReferenceItem<Item>,
  byId: ReadonlyMap<string, Item | null | undefined>) {
  const source = reference(item);
  if (source.resolved) return source.value;
  if (source.explicit) return asSeries(byId.get(key(source.id)));
  let parentId = source.id;
  const visited = new Set<string>();
  while (nonempty(parentId) && !visited.has(key(parentId))) {
    visited.add(key(parentId));
    const parent = byId.get(key(parentId));
    if (!parent) return null;
    if (type(parent) === 'Series') return parent;
    parentId = parent.ParentId;
  }
  return null;
}

export async function resolveSeriesAsync<Item extends SeriesReferenceItem>(item: SeriesReferenceItem<Item>,
  lookupById: (id: string) => Item | null | undefined | PromiseLike<Item | null | undefined>) {
  const source = reference(item);
  if (source.resolved) return source.value;
  if (source.explicit) return asSeries(await lookupById(source.id));
  let parentId = source.id;
  const visited = new Set<string>();
  while (nonempty(parentId) && !visited.has(key(parentId))) {
    visited.add(key(parentId));
    const parent = await lookupById(parentId);
    if (!parent) return null;
    if (type(parent) === 'Series') return parent;
    parentId = parent.ParentId;
  }
  return null;
}
