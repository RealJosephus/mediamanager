# Moving a server

Start MediaManager on a trusted network with the database connection supplied privately in `MEDIAMANAGER_POSTGRES`. Open the server address in your browser or enter it in MediaManager Client. Choose **Set up a new server**, **Import from Jellyfin** or **Import from Emby**. Administrators can also open **Manage server → Create or migrate a server**. Review the actual paths, storage, server identity, and expected downtime before approving the operation.

On an unconfigured server with no users, choose an import directly. You do not need to create an administrator, enter an old password or sign in before importing. Keep this page open while the server restarts. Check the imported identity and folders, approve the switch and sign in with an account from the source. When managing the launch settings yourself, start the verified destination with the reported paths and schema.

Keep first setup on a trusted local network. Anyone with access to an unclaimed server on that network can start setup. The first-run import accepts a server-discovered installation, an operator-configured source or a folder inside the migration workspace. A temporary handle stays in the current Client flow. It cannot grant an administrator session, change an account, select an export destination or connect to a receiver. Once a user exists or setup is complete, use administrator access for migration.

Keep the old installation stopped and intact. Test the new instance in isolation. Check the owner, other accounts and permissions, libraries, artwork, playback, subtitles, favorites, watch history, and resume points. Keep any reused assets outside directories that the uninstaller removes. Only one server may write to reused data. A switch of the startup configuration cannot merge subsequent edits.

## Reinstalling with the existing data

Keep the managed data directory, its `current.json`, the selected instance, its PostgreSQL database and all external volumes. Save a private copy of the selector after each successful switch. It records the schema and the name of the connection environment variable. Supply the connection separately. Start the new installation with the same `MEDIAMANAGER_DATA_DIR` and `MEDIAMANAGER_POSTGRES`. Check the server identity, sign in with the existing owner and verify the latest activity before enabling scans.

If the selector is missing, keep the service stopped and locate the saved selector for the last active instance. Check its paths and schema against the retained installation. A `previous-*.json` file refers to the instance from before a switch. Selecting it can hide changes made since then. To restore the confirmed selection, run the following command from the installation directory, substituting absolute paths.

```sh
npm run target:publish -- --source /private/last-active.json --output /managed/current.json
```

Publication checks the database identity and storage settings, and refuses a completed handoff or a missing or replaced bound artwork volume. Reconnect the original volumes before retrying. If the active server has been handed back to Jellyfin or Emby, use the return procedure below. If only a backup remains, use backup recovery in a separate empty directory.

## Choosing the transfer

| Goal | Procedure |
| --- | --- |
| Move a whole Jellyfin installation | Stop it cleanly. Select a detected source or point `MEDIAMANAGER_MIGRATION_JELLYFIN` at its program data. Specify separate configuration, cache and log paths if necessary. Use the import review in Client or run `npm run instance:migrate -- --help`. |
| Avoid another local copy of jellyfin.db | Choose the compact option on a local disk with reliable file locking. The stopped database is reserved until verification finishes. PostgreSQL still needs space. Keep the whole recovery set if SQLite journal files are present. Let the original server recover and shut down cleanly. |
| Return to Jellyfin | Use the full export to a new location. Restore the original media identities, independent configuration and any external mounts. Use the reported launch arguments. The seed database does not reflect later changes. |
| Move to or from Emby | For a first export to a different Emby installation, create its users in Emby and stop it. Choose the detected program data folder in Client or provide a copy in the workspace. The operator can also set `MEDIAMANAGER_MIGRATION_EMBY_TEMPLATE`. Map each user once. The conversion writes a new folder. When returning to the original Emby installation, keep the exchange files with the instance to reuse the original accounts and settings. |
| Move a database that will only fit at the destination | Use the database receiver or manual pipe. Move the matching configuration, metadata, sidecars and plugin databases separately while the source remains stopped. |
| Send a Jellyfin installation directly to another computer | Use the full instance receiver. Keep the original media paths mounted on the destination. The source needs no staging space for a second main database or artwork tree. |
| Review with an administrator login only | Review the inventory in the client. A full migration also requires access to the stopped files. An API account alone cannot establish that the database and external assets are consistent. |

For a container on either side, use the paths visible inside that container and persistent volumes. The bind source lives on the Docker daemon host. Stop all writers on the old volume and give the new instance its own volume. Verify that media and rclone mounts are visible to the destination service account before starting a scan. Run `npm run instance:storage -- --help` to check mappings.

Before returning, compare each current folder with the original library path. The selected instance's storage settings can identify a local mapping even when a different folder already exists at the old location. If you have configured a separate storage file, use the same `MEDIAMANAGER_STORAGE` as the running server. For a virtual or composed mount, check the storage connections and make the same media available at the original path before scanning. Keep any rclone mounts available to the new service account. The return plan does not move your media or change mounts.

An empty media directory may be a disconnected mount. Restore it and review again, or confirm that it should be empty. A changed directory identity or a newly empty folder during transfer prevents switching to the new server. Recheck the mount as the service account before starting a scan.

If the database import finishes while a media volume is offline, restore the mount at the reviewed path. Select **Recheck media folders**. This checks the approved paths and creates the missing read-only storage settings. The imported database stays in place. An intentionally empty folder must have been confirmed before import and must still be the same directory. Check each mount before retrying. Switching still requires your approval.

During first setup, a resumable result survives closing the page or restarting the service. Reopen the original setup address, select the same import and continue to **Resume setup**. Read the `code` field of `setup-resume.json` in the original setup instance. Enter it only on that server. A successful reconnect replaces the code. Keep the file private and use the expiration recorded in it. The server verifies the selected installation, imported files, artwork and account set before offering the result. If the check fails, keep both installations and inspect the changes before proceeding.

If the replacement cannot start, MediaManager keeps the original selection and attempts to reopen that server. Confirm its identity at the original address. Check the target port, media mounts and permissions in the server logs. After fixing the problem, reopen the saved result and approve the switch again. Use the latest resume code after a failed switch. This retries startup with the same imported database. If any reviewed settings, accounts or assets have changed, keep both instances and review them before making a new selection.

Signed-in administrators can recheck mounts in their original session while the result is available. If the result has expired, a different mapping is needed, or the server has an older result without the mount review, use `instance:storage` on the imported instance. You do not need to import the database again.

## Keeping artwork with the catalog

Stop the source before review. For Emby, keep `data/library.db`, `data/users.db`, the configuration and the corresponding metadata tree together. The default tree is `metadata` under the program data folder. A custom Emby `MetadataPath` names its parent. In Jellyfin the same setting names the tree itself.

If the artwork lives on its own volume, mount it alongside the stopped installation in the migration workspace. Choose **My metadata is in a separate folder** and enter its relative path. For example, with `/transfer` as the workspace and the artwork mounted at `/transfer/artwork/metadata`, enter `artwork/metadata`. Emby uses a writable directory named `metadata` under its configured parent. Keep its original contents and directory structure. Never select a media library as the metadata folder.

An operator can fix the incoming artwork location with `MEDIAMANAGER_MIGRATION_METADATA`. For a separate Emby export template, use `MEDIAMANAGER_MIGRATION_EMBY_TEMPLATE_METADATA`. The current MediaManager instance supplies the artwork on return.

For a same-machine replacement, keep the old data when uninstalling the old application or removing a container. Leave **Reuse the original metadata folder** enabled and confirm exclusive access. Keep the existing native database and the only copy of the artwork. For Jellyfin, leave compact reading enabled on a local disk with reliable file locks. Emby reads the stopped original directly and records field differences against its verified catalog. Keep `.mediamanager-exchange` with the destination. A first import of a 40 GiB database and 100 GiB of artwork needs no second copy of either for the return. The active PostgreSQL database and conversion workspace still need space.

Plan for the converted database, temporary SQLite files, indexes, logs, private plugin files and receipts on their respective volumes. Returning creates the destination database in a new folder. The original databases and previous PostgreSQL schemas stay in place. Each additional import creates a new schema.

For in-place handovers, **Already on disk** lists the current or last handed-off PostgreSQL catalog, any Emby template databases, earlier catalogs and setup databases separately. Each PostgreSQL installation includes its control tables, indexes and TOAST storage. The history follows matching local creation records through managed imports. Unrelated installations, unrecorded imports and restored or replaced schemas can occupy additional space. Check the database host for total allocation and WAL. The copy estimate covers full copies only. A separate independent Emby copy also retains the original files and creates a working artwork tree.

Both handoffs check the actual images, chapter pictures and external tracks before publishing. Keep both files of a VobSub pair together. The wizard uses the reviewed media mounts. For an offline Emby handoff with local sidecars, pass `--paths /transfer/media.json` in each direction. A mapping such as `{"/films":"/mnt/movies"}` lets the checker open a file stored as `/films/Winter.en.srt` under the mounted directory. This leaves the file in place. Keep the original media path available when starting the native server. An unverified local reference blocks in-place publication. Restore the mount or file and repeat the review.

Check **Server details** before switching. Restore missing mounts first. In Docker, bind the writable metadata directory at the exact path shown to the destination. Only one server may write. An old database paired with subsequently edited images cannot restore an earlier point in time.

If Emby left a nonempty transaction log beside `library.db` or `users.db`, keep all recovery files with their database. Let Emby complete recovery and shut it down cleanly. If the handover reports missing files or conflicting edits, check the private `handoff-review-*.json` report and fix the source before retrying. No destination is published for these errors.

### Returning on the same machine

1. Close playback and stop the other server. In **Manage server → Create or migrate a server**, choose the destination and review on this server. For Emby, select the unchanged original program data. This reuses the original user identities. Keep the original databases and the active metadata volume mounted.
2. Confirm handover. MediaManager closes the database before conversion. Once published, the previous installation serves only the result to the requesting administrator session for 30 minutes. Save the destination path and any instructions. The `.mediamanager-handoff` directory prevents this instance from reopening its database after a restart. If a handover is interrupted, keep both services stopped and inspect the destination and receipt before recovering.
3. Stop the MediaManager service. Start Jellyfin with the reported paths, or point Emby at the newly verified program data. Check sign-in, library access, images, favorites and resume. Retain the PostgreSQL data and the original installation.
4. To come back, shut down the native server cleanly. Start a fresh MediaManager setup with the same PostgreSQL connection. If the managed installation still has its original `current.json`, run `npm start -- --setup-after-handoff` once on a trusted network. This requires a completed handover. It preserves the previous selection inside `.mediamanager-handoff`, keeps the old database stopped and opens first setup in the same data directory. The wizard suggests the last delivered folder in this workspace, unless an operator has set an explicit source. Check this path before confirming. The suggestion survives a restart. Use normal startup thereafter. For a manually selected installation, start setup in an empty `MEDIAMANAGER_DATA_DIR` without the old selection variables. Import the most recent native folder. On an Emby return the wizard looks up the sealed handover in PostgreSQL. If it cannot identify a unique source, an operator can specify `MEDIAMANAGER_MIGRATION_PREVIOUS_SCHEMA` on the server. An altered catalog or mismatched artwork volume blocks the conversion.

When the managed installer reopens setup after a local handover, it can also recover MediaManager's cross-source watch history, duplicate-event receipts, channel order, disabled channels and guide exclusions. Keep the stopped installation, both volumes and the same PostgreSQL database. The native programs never receive these records. Setup checks the original directory identities and database ownership before publishing. It only restores users with matching account and internal IDs and channels with matching item and provider IDs. A changed snapshot or a conflicting target row stops the restore. Independent imports and handovers made before this feature have no local permission to recover these records.

If power fails while switching to the verified empty setup, check `current.json`. If it still selects the handed-off instance, repeat `--setup-after-handoff` with the same workspace, database and port. The installer can reuse its pending selection only while the original receipt, setup files and empty database still match. If it reports a changed or incomplete setup, preserve both folders and the original selection for inspection. Once the new setup is selected, restart normally.

For offline operation, run the migration tools from the new installation or a separate copy of the tools. Stop both services first and verify the output before starting the destination. The CLI has no running server to fence. For Jellyfin use `--mode compact --metadata reuse` when importing and `--metadata reuse` when returning. For Emby the following commands demonstrate one complete cycle with a local administrator whose password can be transferred.

```sh
npm run emby:import -- --source /transfer/emby --admin-user Alice --metadata reuse --output /transfer/manager --schema media_first --postgres-url-env MEDIAMANAGER_POSTGRES
npm run emby:export -- --source /transfer/manager --template /transfer/emby --metadata reuse --output /transfer/returned --schema media_first --postgres-url-env MEDIAMANAGER_POSTGRES
npm run emby:import -- --source /transfer/returned --metadata reuse --previous-schema media_first --output /transfer/next --schema media_next --postgres-url-env MEDIAMANAGER_POSTGRES
```

## Reviewing Emby results

First setup automatically keeps eligible local Emby administrator logins. If none can be transferred, set a local password for an active administrator in Emby before trying again. For an import from **Manage server** or the CLI, you can select an active Emby administrator. A new password cannot promote an ordinary user or unlock a disabled account. If an old catalog has no role information and no known active administrator, select an owner explicitly and assign a new password.

Client shows counts by category. The detailed report in `.mediamanager-exchange/report.json` can contain private paths, identifiers and field values. Keep it with the protected server files. Check external references and missing files, restore mounts and resolve conflicting edits before a cutover. Keep the original data for fields that have no equivalent in the other product.

In **Manage server**, you can keep your existing MediaManager administrator login when its name matches one active Emby administrator exactly. You can also use an eligible administrator's original local Emby password or choose a new password. In the CLI, look for `canKeepPassword` in the private `emby:inspect -- --source <folder> --accounts list` result. Use `--admin-user Alice` to keep that login. Add `--admin-password-env MM_NEW_PASSWORD` to set a new password instead. For a first export to a template, Client preselects accounts only when both the name and ID match. Check each pairing, especially when two people have used the same name.

On a fresh import, other active local administrators with transferable credentials and policies keep their roles and original passwords. The signed-in review in **Manage server** lists these administrators. A new password applies only to the selected owner. A return to an existing MediaManager instance keeps the administrators of that instance.

An enabled local user can continue with the same password when both the credential and access rules can be transferred. Disabled and locked accounts stay restricted. External sign-in, unknown credentials and unsupported access rules need individual review. No ordinary account receives administrator rights automatically. A managed installation can offer a switch when only login setup or playback details such as unsupported skip markers remain. Keep the original data and check those details in the report. The server verifies the imported permissions again at the switch.

Sign in to MediaManager once with an older Emby local password to upgrade it before exporting to Jellyfin. If the export reports pending logins, those users will need a password reset on Jellyfin. Returning to the original Emby installation preserves its own credentials. Accounts created only in MediaManager have no original Emby login and require setup on Emby.

If you bring that Emby installation back again, keep its private `.mediamanager-exchange` folder. Client recognizes the saved MediaManager server and skips administrator setup when it already has users. Sign in with the previous MediaManager password after switching. The CLI shows `restoredServerId` when you inspect with `--accounts list`. Omit `--admin-user` and `--admin-password-env` for that return.

## An SSH receiver managed from Client

Use the same release at both ends. The receiver binds the reviewed output to its parent directory's device and file identity. Replacing the directory or mounting a different volume at the same path invalidates approval. Check the mount and review the destination again. A database-only transfer never sends the private catalog to a receiver that omits its destination identity.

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

Both SSH receivers report exit status `7` when a write exhausts the receiving volume or its quota. This can happen after approval as SQLite builds indexes and journals. Free space on that volume, preserve partial transfers and review the destination again. The sender checks this status only for an approved delivery. Keep the receiver's exit status intact in any command wrapper.

## Full Jellyfin instance over SSH

Use this route for an independent Jellyfin copy of a MediaManager installation. It includes private accounts, configuration, logs, cache, program data, artwork, plugin code and plugin databases. Only trust a sender whose files you would install. Media files stay on their volumes. Review plugins and local settings such as certificate paths before starting the destination. Stop the source before giving the new installation access to shared writable media.

1. Prepare the receiver as above with its own restricted key and alias, for example `instance-receiver`. Use the same tool version at both ends. Choose an unused directory below a private local parent. Protect the entire parent from other writers. Provide enough room for the files, SQLite, its journal and filesystem overhead. Run the receiver as the owner of the future Jellyfin files.
2. Mount every library at its original Jellyfin path. Put the complete list in a receiver-owned file outside the bundle. For example, `[{"root":"/srv/films"},{"root":"/srv/empty","allowEmpty":true}]` approves one intentionally empty mount. Use `[]` for no libraries. A missing, linked, unexpected or substituted mount blocks publication. For Docker, all these paths and the final installation path must be visible under the same names to the receiver and to Jellyfin.
3. Use this remote command in the SSH configuration and force the same command on the receiving key.

```sshconfig
RemoteCommand /usr/bin/node /opt/mediamanager/tools/database/stream-jellyfin.ts instance-receiver --expect-server-id SERVER_ID --output /private/incoming/library --libraries /private/libraries.json
```

4. Set `MEDIAMANAGER_MIGRATION_SSH_INSTANCE_RECEIVER=instance-receiver` on MediaManager. This is separate from the database alias. In Client, select the full installation in the SSH delivery options. Review the ID, target, mount list and available space. Sending the database alone never authorizes sending files. The service pauses during delivery and resumes afterwards. Leave other writers stopped.
5. Keep the receiver's directory intact through disconnections. A retry rechecks the approved roots, hashes completed files and requests only missing files in the same generation. It restarts an incomplete file or database. If the receiver was killed during SQLite creation, leave the private database and journals in place. Only a confirmed transfer with the same receipt reclaims the interrupted work. Review leaves the files intact. If the source has changed, preserve the old bundle and configure a fresh output. Only a verified receipt and the published `instance` directory indicate success. A replay after a lost receipt also verifies the published tree. Never start the hidden staging tree.
6. With MediaManager stopped, test Jellyfin alone using the published `instance/data`, `instance/config`, `instance/cache` and `instance/log` directories. Verify logins, resume positions, artwork and external tracks before removing the original. Existing private databases remain in the source. Conflicting Intro Skipper edits require resolution before another transfer.

For a cold transfer or retry with the service stopped and PostgreSQL running, review with the following command. Append `--output /private/incoming/library --destination REVIEW_DIGEST --stopped confirmed --private confirmed` using the exact reviewed destination digest to deliver. The sender measures and then streams the catalog under separate read-only snapshots, compares their digests and rechecks the source tree before authorizing publication. Only known plugin companions may require temporary local SQLite space.

```sh
node tools/database/stream-jellyfin.ts instance-send --instance /private/manager --receiver instance-receiver --ssh-config /private/keys/config --expect-server-id SERVER_ID --schema media --postgres-url-env MEDIAMANAGER_POSTGRES
```

## Manual pipe

On a trusted receiving computer with a binary-safe shell, use a verified SSH connection. The source server must be stopped and PostgreSQL must remain available. Provide the database connection privately to the remote command. Run the following in the destination MediaManager installation after replacing the example values.

```sh
ssh -a -T -o StrictHostKeyChecking=yes -o ClearAllForwardings=yes operator@media-host \
  'cd /opt/mediamanager && npm --silent run db:send -- --schema media --postgres-url-env MEDIAMANAGER_POSTGRES --expect-server-id SERVER_ID' \
  | npm --silent run db:receive -- --output /private/incoming/returned.db --expect-server-id SERVER_ID
```

Keep standard error separate. Never log the pipe. It carries private user and server data. Each record must fit within 256 MiB after encoding. The receiver builds the database with its own trusted schema, checks table digests, sequence positions, migration history and foreign keys, and reads back the result before and after publication. The stream checksum verifies integrity. SSH authenticates the peer.

If the receiver already has a private PostgreSQL connection, it can instead run `npm run db:export -- --schema media --postgres-url-env MEDIAMANAGER_POSTGRES --expect-server-id SERVER_ID --output /private/incoming/returned.db` locally.
