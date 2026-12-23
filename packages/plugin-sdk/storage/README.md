# Storage contract

Register a factory with `context.register('storage', { type, create, defaults })`. Each adapter implements `stat`, `listPage`, `openRead`, `health` and `close`, exposes a frozen `capabilities` object, and implements the methods its write and watch capabilities enable. [Capability fields](../../../src/storage/registry.ts)

## Mounts, identity and writes

Storage configuration stores credential references. For example, an AList instance can use `credentialRef` for the API token and `directoryPasswordRef` for a protected directory. Both name environment variables on the server. An adapter receives the resolved directory password only when it opens. The instance declaration rejects an inline `password` field. Changing the directory password in the environment requires reopening the instance.

A mount maps a virtual `path` to an `instanceId` and adapter `root` (default `/`). The longest matching mount wins. Each mount, including a plugin default, explicitly grants the write capabilities it needs from the instance. `atomicReplace` also requires `replace`. To accept an ISO timestamp in `write(path, bytes, { modified })`, declare `writeModified` and expose the stored value in `stat().modified`.

On Linux, the Local adapter uses the kernel's exclusive rename operation to publish files and directories without replacing a destination. Its native storage helpers use Koffi. On 32-bit musl installations, build Koffi for the host ABI before loading these helpers.

Before publishing a writable mount, the host checks the configured instance and credentials in a temporary plugin host. The factory receives `capabilitiesOnly: true` and `existingRootsOnly: true`. It can return the configured adapter without opening a connection or creating a root. The host reads its capabilities and closes it.

An `itemId` binding takes precedence over the stored library path. Otherwise the longest matching `posix`, `windows` or `uri` identity prefix selects the access path. Media and metadata can use separate mounts. URI prefixes match the scheme, origin and path. Use `@mediamanager/plugin-sdk/storage/uri` to encode the complete URI, including its original query, as one adapter name. Portable File mount roots use filesystem paths. [URI helpers](uri.ts)

For a nested filesystem mount, `caseSensitive` controls how its name matches the stored identity path. Omitting it inherits the containing mount's rule. Each component above the child still follows its own rule. [Identity path matching](../../../src/storage/identity-mapping.ts)

Optional `getSpace(path, { signal })` reports `{ freeBytes, usedBytes, deviceId, storageType }` for the owning filesystem or quota, or `null` when unavailable. Byte counts are nonnegative integers. Use `bigint` for exact large values. Both description fields are optional.

## Directory listings and movie deletion

Each `listPage` result carries `entries`, `complete` and `deletionSafe`. For a deletion-safe snapshot, the adapter must declare `directorySnapshot`, return the same nonempty `snapshot` with `consistency: 'snapshot'` and `deletionSafe: true` on every page, and finish enumeration. VFS rejects incomplete pagination and marks directories with nested mounts unsafe for deletion. [VFS listing](../../../src/storage/vfs.ts)

When inferring a movie’s containing folder, single and bulk deletion check the actual filename on each media and metadata volume. The server can remove the directory when every applicable listing shows it is dedicated to that movie. A weak listing preserves the folder and sidecars identified by name alone. The bound movie and independently verified parts in its physical directory can still be removed.

## File backups and restore

For each selected VFS file, backup binds the instance and backend path to the device and inode of the mount root. It also checks each existing path component with `fileStat(path, { bigint: true })` and records the mountpoint identity wherever the device changes. A file on an unverifiable root, including the built-in WebDAV and AList mounts, causes HTTP 422 before archive publication. Omit that file scope to back up the remaining scopes.

Restore checks the binding before scheduling a restart and again before journaling and replacing each mounted file. The destination file needs `create`, `replace` and `atomicReplace`. A missing file also needs `delete` for rollback. Each missing parent needs `mkdir` and `delete` on its own mount.

Format 3 stores scheduled task history on the host filesystem used by the scheduler. Format 2 archives restore task history to their recorded VFS volume. Format 1 archives can restore host configuration and database rows, and require a newer archive for mounted files.

## Read handles and source responses

`openRead(path, options)` returns a `stream` of bytes and an idempotent asynchronous `close()`. Report the actual `contentLength`, `totalSize`, range and `version` when known. The caller closes the handle after reading or on early exit. A nonempty version marked `versionReliability: 'strong'` on `stat()` identifies the exact bytes. A mount can declare that guarantee with `reliableVersion`. For a strong version, `openRead` with `ifMatch: version` must return those bytes or fail.

With `randomRead: true`, an adapter can implement `openReadSnapshot(path, { signal })`. The handle has `kind: 'file'`, a `bigint` `size`, a `version`, `readAt(position, buffer)` and `close()`. Each read fills the buffer from the same open object at the given `bigint` offset or rejects a change. Optional `verify()` checks the handle before serving another range. Local holds one file descriptor.

Optional `openResponse(path, { signal, rangeHeader, ifRange, requestHeaders, identityEncoding })` returns `{ statusCode, headers, contentLength, stream, close }`, including upstream errors and their bodies. `openRead` rejects a failed read. VFS derives a 200 or 206 response for byte-only adapters. The HTTP adapter reports headers for the delivered body, drops the compressed length after decoding, and releases requests, responses, decoders and sockets on close or abort.

For `identityEncoding: true`, request `Accept-Encoding: identity` from HTTP origins and reject encoded media before decoding. A byte window indexes the original file. A single range must contain one contiguous sequence of bytes. Use `isMultipartResponse` from `@mediamanager/plugin-sdk/storage/range` to reject multipart bodies for single ranges even if their outer length and `Content-Range` look correct.

## Watch handles

An adapter declaring `watch: true` implements `watch(path, { signal, onChange, onError })`. Change events have an absolute adapter `path` and a `type` of `'change'` or `'rename'`. They signal that the caller should refresh that path.

Report errors with `onError(error, { terminal })`. A `false` value keeps the subscription active. A `true` value ends all further changes and closes the combined VFS subscription. A missing terminal flag is a terminal `invalid-response`. If setup fails, release partially opened handles and reject `watch()`. On success, return an idempotent asynchronous `close()`. Abort and explicit close release resources without an error callback.

The Local adapter rejects symlink or junction roots, skips unsafe subtrees with a nonterminal error, and keeps watching accessible directories. It validates native callback names before resolving descendants. Malformed names invalidate only the watched directory and report `watchPath` and `callbackName`. A Windows deletion callback naming the watched directory releases that subtree. [Local watcher](../../../plugins/local/watch.ts)
