import type { PermissionRow, UserDatabase } from './user-contracts.js';
import type { UserPolicy } from './native.js';

// Keep the native nonnegative PermissionKind space and upload permission
// intact. Only the Emby routes interpret these server-owned rows. They
// travel with the account through the same database exchange as its ACL.
export const subtitlePermissionKinds = Object.freeze({ download: -0x4d4d5301, remove: -0x4d4d5302 });
const kinds = subtitlePermissionKinds;
export type SubtitlePermissions = Record<keyof typeof kinds, boolean>;

export function subtitlePermissions(rows: readonly Pick<PermissionRow, 'Kind' | 'Value'>[]): SubtitlePermissions {
  const granted = (kind: number) => {
    const matches = rows.filter(row => row.Kind === kind);
    return matches.length === 1 && matches[0]!.Value === true;
  };
  return { download: granted(kinds.download), remove: granted(kinds.remove) };
}

export async function writeSubtitlePermissions(database: UserDatabase, UserId: string, rows: readonly PermissionRow[],
  permissions: SubtitlePermissions) {
  for (const key of ['download', 'remove'] as const) {
    const Kind = kinds[key];
    const previous = rows.filter(row => row.Kind === Kind);
    if (previous.length === 1 && previous[0]!.Value && permissions[key]) continue;
    if (previous.length) await database.deleteWhere('Permissions', { UserId, Kind });
    if (permissions[key]) await database.insert('Permissions', { UserId, Kind, Value: true, RowVersion: 0n });
  }
}

// Associate the projection with this exact policy snapshot. Never accept
// grants from a submitted DTO or from user-editable display preferences.
const projections = new WeakMap<object, SubtitlePermissions>();

export function projectSubtitlePermissions(policy: UserPolicy, rows: readonly PermissionRow[]) {
  projections.set(policy, subtitlePermissions(rows));
  return policy;
}

export function embySubtitlePolicy(policy: object & { EnableSubtitleManagement: unknown }, elevated: boolean) {
  const grants = projections.get(policy);
  return {
    EnableSubtitleDownloading: elevated || policy.EnableSubtitleManagement === true || !!grants?.download,
    EnableSubtitleManagement: elevated || !!grants?.remove,
  };
}
