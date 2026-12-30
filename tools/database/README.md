# Moving a server

Start MediaManager on a trusted network with the database connection supplied privately in `MEDIAMANAGER_POSTGRES`. Open the server address in your browser or enter it in MediaManager Client. Choose **Set up a new server**, **Import from Jellyfin** or **Import from Emby**. Administrators can also open **Manage server → Create or migrate a server**. Review the actual paths, storage, server identity, and expected downtime before approving the operation.

On an unconfigured server with no users, choose an import directly. You do not need to create an administrator, enter an old password or sign in before importing. Keep this page open while the server restarts. Check the imported identity and folders, approve the switch and sign in with an account from the source. When managing the launch settings yourself, start the verified destination with the reported paths and schema.

Keep first setup on a trusted local network. Anyone with access to an unclaimed server on that network can start setup. The first-run import accepts a server-discovered installation, an operator-configured source or a folder inside the migration workspace. A temporary handle stays in the current Client flow. It cannot grant an administrator session, change an account, select an export destination or connect to a receiver. Once a user exists or setup is complete, use administrator access for migration.

Keep the old installation stopped and intact. Test the new instance in isolation. Check the owner, other accounts and permissions, libraries, artwork, playback, subtitles, favorites, watch history, and resume points. Keep any reused assets outside directories that the uninstaller removes. Only one server may write to reused data. A switch of the startup configuration cannot merge subsequent edits.

## Choosing the transfer

| Goal | Procedure |
| --- | --- |
| Move a whole Jellyfin installation | Stop it cleanly. Select a detected source or point `MEDIAMANAGER_MIGRATION_JELLYFIN` at its program data. Specify separate configuration, cache and log paths if necessary. Use the import review in Client or run `npm run instance:migrate -- --help`. |
| Avoid another local copy of jellyfin.db | Choose the compact option on a local disk with reliable file locking. The stopped database is reserved until verification finishes. PostgreSQL still needs space. Keep the whole recovery set if SQLite journal files are present. Let the original server recover and shut down cleanly. |
| Return to Jellyfin | Use the full export to a new location. Restore the original media identities, independent configuration and any external mounts. Use the reported launch arguments. The seed database does not reflect later changes. |
| Move to or from Emby | For a first export to a different Emby installation, create its users in Emby and stop it. Choose the detected program data folder in Client or provide a copy in the workspace. The operator can also set `MEDIAMANAGER_MIGRATION_EMBY_TEMPLATE`. Map each user once. The conversion writes a new folder. When returning to the original Emby installation, keep the exchange files with the instance to reuse the original accounts and settings. |
| Move a database that will only fit at the destination | Use a receiver below. Both methods transfer the Jellyfin main database only. Move the matching configuration, metadata, sidecars and plugin databases separately while the source remains stopped. |
| Review with an administrator login only | Review the inventory in the client. A full migration also requires access to the stopped files. An API account alone cannot establish that the database and external assets are consistent. |

For a container on either side, use the paths visible inside that container and persistent volumes. The bind source lives on the Docker daemon host. Stop all writers on the old volume and give the new instance its own volume. Verify that media and rclone mounts are visible to the destination service account before starting a scan. Run `npm run instance:storage -- --help` to check mappings.

Before returning, compare each current folder with the original library path. The selected instance's storage settings can identify a local mapping even when a different folder already exists at the old location. If you have configured a separate storage file, use the same `MEDIAMANAGER_STORAGE` as the running server. For a virtual or composed mount, check the storage connections and make the same media available at the original path before scanning. Keep any rclone mounts available to the new service account. The return plan does not move your media or change mounts.

An empty media directory may be a disconnected mount. Restore it and review again, or confirm that it should be empty. A changed directory identity or a newly empty folder during transfer prevents switching to the new server. Recheck the mount as the service account before starting a scan.

If the database import finishes while a media volume is offline, restore the original mount at the reviewed path. Select **Recheck media folders** on the result page. This only checks the approved paths and creates missing read-only storage settings. The imported database stays in place. Switching still requires your approval. The operation is available in the same setup flow or to the same signed-in administrator while the result is open, for 30 minutes after the last check. For a different mapping or a closed result, use `instance:storage` on the imported instance.

## Keeping artwork with the catalog

Stop the source before review. For Emby, keep `data/library.db`, `data/users.db`, the configuration and the corresponding metadata tree together. The default tree is `metadata` under the program data folder. A custom Emby `MetadataPath` names its parent. In Jellyfin the same setting names the tree itself.

If the artwork lives on its own volume, mount it alongside the stopped installation in the migration workspace. Choose **My metadata is in a separate folder** and enter its relative path. For example, with `/transfer` as the workspace and the artwork mounted at `/transfer/artwork`, enter `artwork`. Select the tree containing the images, including the original directory layout. Never select a media library as the metadata folder.

An operator can fix the incoming artwork location with `MEDIAMANAGER_MIGRATION_METADATA`. For a separate Emby export template, use `MEDIAMANAGER_MIGRATION_EMBY_TEMPLATE_METADATA`. The current MediaManager instance supplies the artwork on return.

The import review estimates copies using logical file sizes. With 40 GiB of Emby databases and 100 GiB of metadata, allow 240 GiB for these copies. The return folder keeps 140 GiB and the new instance uses another 100 GiB of artwork. Keep the private exchange folder with the instance. Filesystem copy-on-write can reduce physical usage. A compact Jellyfin import skips the database copy and can reuse the artwork under exclusive control.

Allow additional room for private files, conversion and receipts. A clean converted SQLite catalog stays in the work area until publication succeeds. Check the PostgreSQL volume separately for tables, indexes and transaction logs. The copy estimate excludes all of these costs.

Check the source and destination under **Server details**. Restore missing mounts before switching. If you reuse a Jellyfin metadata folder, only the new server may write to it. Later edits can invalidate an old database and artwork pair. Keep an independent consistent snapshot if you need to roll back.

## Reviewing Emby results

First setup automatically keeps eligible local Emby administrator logins. If none can be transferred, set a local password for an active administrator in Emby before trying again. For an import from **Manage server** or the CLI, you can select an active Emby administrator. A new password cannot promote an ordinary user or unlock a disabled account. If an old catalog has no role information and no known active administrator, select an owner explicitly and assign a new password.

Client shows counts by category. The detailed report in `.mediamanager-exchange/report.json` can contain private paths, identifiers and field values. Keep it with the protected server files. Check external references and missing files, restore mounts and resolve conflicting edits before a cutover. Keep the original data for fields that have no equivalent in the other product.

In **Manage server**, you can keep your existing MediaManager administrator login when its name matches one active Emby administrator exactly. You can also use an eligible administrator's original local Emby password or choose a new password. In the CLI, look for `canKeepPassword` in the private `emby:inspect -- --source <folder> --accounts list` result. Use `--admin-user Alice` to keep that login. Add `--admin-password-env MM_NEW_PASSWORD` to set a new password instead. For a first export to a template, Client preselects accounts only when both the name and ID match. Check each pairing, especially when two people have used the same name.

On a fresh import, other active local administrators with transferable credentials and policies keep their roles and original passwords. The signed-in review in **Manage server** lists these administrators. A new password applies only to the selected owner. A return to an existing MediaManager instance keeps the administrators of that instance.

An enabled local user can continue with the same password when both the credential and access rules can be transferred. Disabled and locked accounts stay restricted. External sign-in, unknown credentials and unsupported access rules need individual review. No ordinary account receives administrator rights automatically. A managed installation can offer a switch when only login setup or playback details such as unsupported skip markers remain. Keep the original data and check those details in the report. The server verifies the imported permissions again at the switch.

Sign in to MediaManager once with an older Emby local password to upgrade it before exporting to Jellyfin. If the export reports pending logins, those users will need a password reset on Jellyfin. Returning to the original Emby installation preserves its own credentials. Accounts created only in MediaManager have no original Emby login and require setup on Emby.

If you bring that Emby installation back again, keep its private `.mediamanager-exchange` folder. Client recognizes the saved MediaManager server and skips administrator setup when it already has users. Sign in with the previous MediaManager password after switching. The CLI shows `restoredServerId` when you inspect with `--accounts list`. Omit `--admin-user` and `--admin-password-env` for that return.

## An SSH receiver managed from Client

1. Install the MediaManager tools and their runtime dependencies at the destination. A running MediaManager server and database login are unnecessary there. Use a dedicated account, a private output directory and a new filename on a local filesystem capable of hard links. Allow space for SQLite and its transaction journal.
2. On the sending service account, independently verify the SSH host key. Configure a dedicated OpenSSH alias and key. Restrict the remote key to the receiver command and disable forwarding. Replace `SERVER_ID` with the exact source identity. The receiver checks this value before accepting the transfer. Keep command output free of shell banners.

```sshconfig
Host library-receiver
    HostName receiver.example
    User migration
    IdentityFile /private/keys/transfer
    IdentitiesOnly yes
    UserKnownHostsFile /private/keys/known_hosts
    RemoteCommand /usr/bin/node /opt/mediamanager/tools/database/stream-jellyfin.ts receiver --expect-server-id SERVER_ID --output /private/incoming/returned.db
```

3. Set `MEDIAMANAGER_MIGRATION_SSH_RECEIVER=library-receiver` on the sending MediaManager server. Optionally set `MEDIAMANAGER_MIGRATION_SSH_CONFIG` to the absolute path of a dedicated, operator-owned SSH config file. Keep the config, private key and known hosts outside media roots, migration workspaces and directories writable by web users. Make sure the service account can run OpenSSH noninteractively.
4. Sign in as administrator and choose **Export to Jellyfin → Review on this server → Between computers**. Enable **Build the database on the SSH receiver**. Review the alias, absolute remote path, ID and free space. A review opens the connection and closes it without sending database contents. Approving delivery also requires confirming the private transfer and the service interruption.
5. Check the verified receipt and stream digest. If the connection breaks after publication, keep the target intact. Check it independently or retry to a new filename. The receiver refuses existing targets and SQLite recovery files.

## Manual pipe

On a trusted receiving computer with a binary-safe shell, use a verified SSH connection. The source server must be stopped and PostgreSQL must remain available. Provide the database connection privately to the remote command. Run the following in the destination MediaManager installation after replacing the example values.

```sh
ssh -a -T -o StrictHostKeyChecking=yes -o ClearAllForwardings=yes operator@media-host \
  'cd /opt/mediamanager && npm --silent run db:send -- --schema media --postgres-url-env MEDIAMANAGER_POSTGRES --expect-server-id SERVER_ID' \
  | npm --silent run db:receive -- --output /private/incoming/returned.db --expect-server-id SERVER_ID
```

Keep standard error separate. Never log the pipe. It carries private user and server data. Each record must fit within 256 MiB after encoding. The receiver builds the database with its own trusted schema, checks table digests, sequence positions, migration history and foreign keys, and reads back the result before and after publication. The stream checksum verifies integrity. SSH authenticates the peer.

If the receiver already has a private PostgreSQL connection, it can instead run `npm run db:export -- --schema media --postgres-url-env MEDIAMANAGER_POSTGRES --expect-server-id SERVER_ID --output /private/incoming/returned.db` locally.
