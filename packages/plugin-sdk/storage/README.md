# Storage contract

Register a factory with `context.register('storage', { type, create, defaults, instanceSettings })`. Each adapter implements `stat`, `listPage`, `openRead`, `health` and `close`, exposes a frozen `capabilities` object, and implements the methods its write and watch capabilities enable. [Capability fields](../../../src/storage/registry.ts)

## Mounts, identity and writes

Use [StorageInstanceSettings](contracts.ts) to expose a connection editor to administrators. Declare a label, the fields, defaults for every public field, required field IDs, the public fields that determine the credential scope, and the write permissions the administrator may enable. The editor uses the same field kinds as package settings. Each secret belongs to one instance and has no default. Include all destination and account selectors in `scope`. The plugin owns protocol validation, authorization headers and the mapping from configuration to adapter capabilities.

```ts
const instanceSettings = {
  label: 'Remote library', required: ['endpoint'], scope: ['endpoint', 'username'],
  defaults: { endpoint: '', username: '' }, permissions: ['create', 'replace'],
  fields: [
    { id: 'endpoint', kind: 'text', label: 'Server URL' },
    { id: 'username', kind: 'text', label: 'Username' },
    { id: 'password', kind: 'secret', label: 'Password' },
  ],
} as const;
```

In the client, open **Storage connections** to add or edit a connection. Leave an assigned credential blank to retain it, or use its clear switch. A scope change requires re-entry or explicit removal of every assigned credential. The factory receives only its own secrets through `options.credentials`. For example, WebDAV uses a username and password. AList takes an API token and an optional folder password.

The elevated `GET /Storage/Management` returns the declarations, editable instances, mount relationships, proxy addresses and a revision. The corresponding POST checks that revision in the storage write queue. The `secrets` object supplies new strings, omits unchanged keys and uses `null` to clear optional keys. Responses report only assignment. Full configuration reads and binding edits expose presence flags and never return encrypted payloads. An administrator can configure a streaming proxy with its address, signing key and optional separate encryption key. Select and check it in **Storage**.

The server stores encrypted values in its storage definition. The separate file beside it, named by appending `.credentials.key`, must be accessible only to the server account. Keep a separate protected copy for disaster recovery. Server backups exclude the key. A restore on another machine needs the same key at the destination before it can reopen the original connections.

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

An HTTP-backed adapter can return `sourceDate` and `modified` from the final GET response. Use that response's HTTP `Date` and `Last-Modified` values together so a downstream reader can evaluate date-based resume against the origin clock. For `openResponse`, supply these fields as HTTP headers.

With `randomRead: true`, an adapter can implement `openReadSnapshot(path, { signal })`. The handle has `kind: 'file'`, a `bigint` `size`, a `version`, `readAt(position, buffer)` and `close()`. Each read fills the buffer from the same open object at the given `bigint` offset or rejects a change. Optional `verify()` checks the handle before serving another range. Local holds one file descriptor.

Optional `openResponse(path, { signal, rangeHeader, ifRange, requestHeaders, identityEncoding })` returns `{ statusCode, headers, contentLength, stream, close }`, including upstream errors and their bodies. `openRead` rejects a failed read. VFS derives a 200 or 206 response for byte-only adapters. The HTTP adapter reports headers for the delivered body, drops the compressed length after decoding, and releases requests, responses, decoders and sockets on close or abort.

For `identityEncoding: true`, request `Accept-Encoding: identity` from HTTP origins and reject encoded media before decoding. A byte window indexes the original file. A single range must contain one contiguous sequence of bytes. Pass the original Content-Type field to `isSinglePartResponse` from `@mediamanager/plugin-sdk/storage/range`. With Node HTTP, use `headersDistinct` so duplicate fields remain visible. Missing types are acceptable. A multipart body or a second media type cannot describe one byte window.

Use `matchesStorageRange` with the normalized request, parsed Content-Range, response headers and original If-Range. A storage host can cap an open-ended resume when the returned validator matches and the total size is known. Report the actual interval and its length. The reader resumes at the next byte. Closed windows and suffixes must cover the entire requested extent within the file.

If a partial response reports an unknown file size, accept it only for a closed window whose start and end both match exactly. For example, `bytes 2-4/*` satisfies `bytes=2-4`. It cannot establish the end of `bytes=2-6`, `bytes=2-` or a suffix. A full response without a declared length can still stream to EOF.

For HTTP sources, call `validMediaVersion(headers)` from `@mediamanager/plugin-sdk/storage/range` before projecting response headers. Pass Fetch `Headers` or Node's `headersDistinct` to retain duplicates. Reject conflicting tags or dates before returning bytes. For a conditional 206, pass the requested `If-Range` as the second argument to verify a strong tag or the exact HTTP modification date. A full replacement response can have a different validator.

## Watch handles

An adapter declaring `watch: true` implements `watch(path, { signal, onChange, onError })`. Change events have an absolute adapter `path` and a `type` of `'change'` or `'rename'`. They signal that the caller should refresh that path.

Report errors with `onError(error, { terminal })`. A `false` value keeps the subscription active. A `true` value ends all further changes and closes the combined VFS subscription. A missing terminal flag is a terminal `invalid-response`. If setup fails, release partially opened handles and reject `watch()`. On success, return an idempotent asynchronous `close()`. Abort and explicit close release resources without an error callback.

The Local adapter rejects symlink or junction roots, skips unsafe subtrees with a nonterminal error, and keeps watching accessible directories. It validates native callback names before resolving descendants. Malformed names invalidate only the watched directory and report `watchPath` and `callbackName`. A Windows deletion callback naming the watched directory releases that subtree. [Local watcher](../../../plugins/local/watch.ts)
