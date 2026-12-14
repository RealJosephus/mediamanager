// Only this closed set of reasons is safe to send to a backup administrator.
export type BackupReason =
  | 'invalid_version'
  | 'newer_server_required'
  | 'unsupported_engine'
  | 'incompatible_instance'
  | 'invalid_inventory'
  | 'missing_volume_identity'
  | 'duplicate_configuration'
  | 'invalid_attributes'
  | 'invalid_modification_time'
  | 'path_collision'
  | 'backup_directory_overlap'
  | 'missing_database_catalog'
  | 'missing_storage_definition'
  | 'invalid_archive'
  | 'unsupported_database'
  | 'unavailable_volume'
  | 'volume_mismatch'
  | 'unwritable_volume'
  | 'unsupported_timestamp'
  | 'invalid_destination'
  | 'rollback_unsupported'
  | 'directory_unavailable'
  | 'host_file_unavailable';

export class BackupRejection extends Error {
  readonly status = 422;
  readonly reason: BackupReason;

  constructor(reason: BackupReason, detail: string, options?: ErrorOptions) {
    super(detail, options);
    this.reason = reason;
  }
}
