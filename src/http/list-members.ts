import { BindingError, guidValue, member } from './binding.js';

export function embyListMembers(body: object, embyClient: boolean) {
  if (!embyClient || !Object.keys(body).length) return;
  const ids = member(body, 'Ids'), skip = member(body, 'SkipDuplicates');
  if (typeof ids !== 'string' || !ids.trim()) throw new BindingError('Ids', 'Expected a comma-separated list of item IDs.');
  if (skip != null && typeof skip !== 'boolean') throw new BindingError('SkipDuplicates', 'Expected a boolean.');
  return {
    userId: guidValue(member(body, 'UserId') ?? undefined, 'UserId'),
    ids: ids.split(',').map(value => {
      const id = guidValue(value.trim(), 'Ids');
      if (!id) throw new BindingError('Ids', 'Expected an item ID.');
      return id;
    }),
    skipDuplicates: skip === true,
  };
}
