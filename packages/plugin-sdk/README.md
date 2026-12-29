# Node plugin SDK

[Live TV extensions](live-tv/README.md) · [Lyrics providers](lyrics/README.md) · [Subtitle providers](subtitles/README.md) · [Storage adapters](storage/README.md)

From the repository root, run `npm ci` and `npm pack --workspace @mediamanager/plugin-sdk` to build an installable SDK archive. Install that archive in a separate Node.js project to use the same subpaths and TypeScript declarations as a hosted plugin. The archive includes the matching server runtime.

The bundled `@mediamanager/server-runtime` contains the server sources and the JPEG and HarfBuzz source archives. To inspect the SDK's TypeScript sources and codec build inputs, unpack `build-sources.tar.gz` at a project root and copy the bundled runtime to `src/`. The recipes are under `tools/` and the archive decoder's pinned upstream sources and patches are under `tests/storage/fixtures/archive-codec-current/`.

## Publish a plugin

Only install plugins whose publisher and code you trust. Installed modules run in the server process with its operating system permissions. Repository checks validate the downloaded package and its identity. They do not sandbox its code.

Set `mediamanager.entry` in the package's top-level `package.json`. The entry module exports `activate(context)`.

Use the same package `name`, `mediamanager.id` and configuration store (`mediamanager.configurationKey`, if any) across releases. Uninstalling removes the code and retains the package's data and settings. Reinstalling the same package leaves it disabled until an administrator enables it. A package that reuses the ID with a different name or store receives HTTP 409.

Set `mediamanager.defaultEnabled` to `false` to require explicit activation after a first installation from any source. Updates preserve the administrator's current choice. The installer may import the entry module to validate the configuration. Start work in `activate` and release resources when the activation ends.

`context` provides the plugin's `id`, `dataPath`, `cachePath`, `stateStore` (an atomic plugin-scoped key-value store), `getConfiguration()`, `own(dispose)`, `run(operation)`, `register(kind, extension)`, `logger`, and `onReady(capabilities => ...)` for subscribing to narrowed host domain capabilities (`liveTv`, `fileSystem`, `metadataFiles`, `library`, `users`, `userData`, `mediaSegments`, `mediaAnalysis`, `configuration`, `serverVersion`) once the host finishes startup. Plugins must not access internal server storage or database connections directly.

Use `context.stateStore` from the current activation. Each call to `prune` captures the keys to keep when you call it. On disable, replacement or cache cleanup, the host waits for admitted operations to finish before starting a new activation. Calls through the retired store reject with `AbortError`. The contents persist across cache cleanup, restart and reinstallation of the same package.

Use the current activation's `mediaSegments` and `mediaAnalysis` in a segment provider. Pass the caller's signal to scans, fingerprint reads, credit frame reads and `saveMissing`. The host also cancels these operations on disable and waits for pending work to release its resources. Cache maintenance has no analysis or segment publication access. Reacquire both capabilities in the next `onReady` callback. Previously published cues remain stored while the provider is disabled.

Await `context.register('mediaSegment', { name })` before publishing from a plugin task. Pass that exact name to `saveMissing`. A provider that also participates in the server's segment scan can supply `extractMissing(operation)`. The host captures the declaration at registration and rejects duplicate names using Jellyfin's provider identity. To expose existing cues without extracting or writing, check `await mediaSegments.hasPublishedProvider(name)` and register `{ name, readOnly: true }`. The lookup excludes identities assigned to another plugin or an imported provider.

```json
{
  "name": "@example/example",
  "version": "1.2.3",
  "type": "module",
  "mediamanager": { "id": "example", "name": "Example", "entry": "index.js" }
}
```

Use three numeric version components, as in `1.2.3`. Each must fit a signed 32-bit integer so Jellyfin clients can address the installed release. The host provides the `@mediamanager/plugin-sdk` subpaths. It also provides `fast-xml-parser` when you list it in `dependencies`. Bundle other dependencies with your code. To supply an icon, set `mediamanager.imagePath` to a PNG, JPEG, GIF, WebP or AVIF file in the package.

- **Local repositories** use an absolute file URL on the server, such as `file:///D:/plugins/` or `file:///srv/plugins/`. Place each plugin package in its own subdirectory. Publish repositories on other hosts over HTTP or HTTPS.
- **HTTP and HTTPS repositories** serve a public JSON array and ZIP archives from the same origin. Set `checksum` to the ZIP file's 64-character hexadecimal SHA-256 digest. In PowerShell, use `(Get-FileHash ./example.zip -Algorithm SHA256).Hash`.

The catalog can show an icon before installation. A local repository can embed its package icon up to 256 KiB within a 4 MiB budget for encoded images per catalog listing. Remote repositories can specify a public, same-origin `imageUrl` relative to the manifest or as an absolute URL. Omit credentials, query strings and fragments. The browser requests that URL directly. Installation notifications omit catalog images. After installation clients can request the package icon from the server.

```json
[{
  "name": "Example",
  "imageUrl": "./images/example.png",
  "mediamanager": { "id": "example" },
  "versions": [{ "version": "1.2.3", "sourceUrl": "./example.zip", "checksum": "<archive-sha256>" }]
}]
```

Place `package.json` at the root of the ZIP and omit the `scripts` field. Include only regular files and directories. Exclude `node_modules`, hidden entries and links. ZIP entries may be stored uncompressed or compressed with Deflate. The archive can contain up to 4,096 entries. The ZIP file and its total uncompressed contents are each limited to 32 MiB.

### Cancellation during startup

Pass `context.signal` to work that can block in `activate`, `onReady` or `connect`. Register resources with `context.own` as soon as they are opened. Cancelling an installation or shutting down during activation aborts the candidate's signal. The host drains its resources before restoring the previous release. A completed installation is independent of the client that started it.

## Extension contracts

Import `PluginActivationContext` and `PluginExtensionMap` from `@mediamanager/plugin-sdk/plugin-context`. The first argument to `register` selects the exact registration contract. For example, a separately declared route can use `satisfies PluginExtensionMap['route']`.

HTTP routes accept GET, HEAD, POST, PUT, PATCH and DELETE. Register HEAD explicitly to give it the same access checks as GET. The server applies the declared authorization policies before calling the handler. With no policy specified, it requires the default authorization. Use `body: true` to receive a parsed JSON value. The handler validates its schema. Objects, arrays, scalars and null are accepted. Invalid JSON and unsupported content types are rejected before the handler runs. The handler gets a cancellation signal, path parameters, a detached query preserving repeated entries, the remote endpoint, client compatibility flags and an authorization summary. The server keeps request headers, access tokens, raw sockets and user records private.

The second argument to `handle` is a `PluginRouteReply`. Returning ordinary data sends JSON with status 200, even if the data contains fields named `status` and `body`. Return `reply.json(status, data)` for a 200, 201, 202, 4xx or 5xx result, or `reply.noContent()` for 204. The host owns response framing, CORS and serialization. Explicit null properties survive in nested JSON objects and count toward the revision, so deleting a property and clearing it to null are distinct edits. Pass the request's `signal` to pending work. It aborts on client disconnect, plugin retirement or server shutdown.

For conditional edits, give the resource a stable key shared by its read and write methods. After checking access, return `reply.snapshot(key, data, revision)` from GET and HEAD. The host scopes the ETag to the plugin, viewer, key and response profile. The revision defaults to the data. Include any unexposed state whose change would invalidate an edit. Inside the plugin's write transaction, call `reply.checkRevision(key, currentRevision, { requireMatch: true })` immediately before changing the data. Let the host propagate a missing required If-Match (428), malformed condition (400) or stale edit (412). Omit `requireMatch` to allow unconditional writes while still honoring supplied conditions.

```ts
const path = '/ReadingList/{id}';
for (const method of ['GET', 'HEAD'] as const) {
  await context.register('route', {
    method, path,
    async handle({ auth, params, signal }, reply) {
      const list = await lists.forViewer(auth.UserId, params.id, signal);
      return reply.snapshot(list.id, list.entries, list.revision);
    },
  });
}
await context.register('route', {
  method: 'PATCH', path, body: true,
  async handle({ auth, params, signal, body }, reply) {
    return lists.editForViewer(auth.UserId, params.id, signal, list => {
      reply.checkRevision(list.id, list.revision, { requireMatch: true });
      list.update(body);
      return reply.noContent();
    });
  },
});
```

In this example the plugin owns `lists`, including authorization, validation, the transaction and the revision increment.

An `intro` provider receives a detached media description and viewer identity, then returns an iterable of item IDs or paths. The host resolves these references. A `task` factory receives worker paths, localization text lookup, error reporting and admission controls. The library scanner stays inside the host.

## Account authentication

Register an `authentication` provider to connect existing user accounts to a directory. Only administrators can list it through `GET /Auth/Providers` and assign it to an account through `Policy.AuthenticationProviderId`. The built-in provider stays first. The dashboard lists active extensions by display name. Each registration has the stable ID `MediaManager.Authentication.<plugin-id>.<key>`. Start the key with a lowercase ASCII letter and use up to 64 lowercase letters, digits or hyphens. Keep the key stable across updates.

```ts
await context.register('authentication', {
  key: 'staff',
  name: 'Staff directory',
  authenticate(account, password, { signal }) {
    return directory.verify(account.Id, account.Username, password, signal);
  },
  changePassword(account, password, { signal }) {
    return directory.replacePassword(account.Id, password, signal);
  },
});
```

Both operations receive only the immutable account ID and current username, the submitted password and a cancellation signal. Only the assigned provider receives this input. Unknown accounts never trigger directory lookups. The server checks its own access policy and issues and revokes sessions. An unavailable assignment cannot fall back to a local password. Switching the policy back to the built-in provider explicitly restores use of the local credential.

Return a boolean or a promise of one. Return `false` for invalid credentials or a rejected change and throw on service failures. Failed verification counts toward the account lockout threshold. Operational failures do not count as bad passwords. Accept an empty replacement only if your directory allows clearing the password. Honor the signal, never log or persist submitted passwords, and keep diagnostic errors free of credentials. The host checks the active registration and account revision before issuing a session. A successful directory change revokes other devices through the native user password route.

## Account recovery

A `passwordReset` provider appears in the native `GET /Auth/PasswordResetProviders` catalog. Assign its stable `MediaManager.PasswordReset.<plugin-id>.<key>` ID through `Policy.PasswordResetProviderId`. Authentication and recovery can use different providers. Only a local request for an existing account assigned to the active provider reaches `start`. The plugin receives the same immutable identity as an authentication provider.

```ts
await context.register('passwordReset', {
  key: 'staff',
  name: 'Staff recovery',
  async start(account, { signal }) {
    if (!await directory.canRecover(account.Id, signal)) return { Action: 'ContactAdmin' };
    return { Action: 'PinCode' };
  },
  async deliver(account, code, { signal }) {
    return directory.deliverToVerifiedContact(account.Id, code.Pin, code.ExpirationDate, signal);
  },
});
```

Return `ContactAdmin` or `InNetworkRequired` for instructions. Return `{ Action: 'PinCode', PinFile: 'https://accounts.example.org/reset' }` for a directory that handles recovery on its own HTTPS site. Embedded credentials and local paths are rejected. The server does not create a code for these actions.

Return `{ Action: 'PinCode' }` to use the native file and PIN form. Optional `deliver` receives the host-issued PIN and its UTC expiry for delivery to a previously verified destination. Return `true` after delivery. A rejected or interrupted delivery cannot publish a valid new file. Never log the PIN. The host checks expiry, account identity, revision and both provider selections before changing the password and revoking sessions. Only the assigned authentication provider receives a new delegated password. Recovery plugins never receive submitted redemption codes.

## Metadata defaults and media images

Import the provider and extension types from `@mediamanager/plugin-sdk/metadata/contract`. Register the extension with `context.register('metadata', extension)` from an `onReady` handler when `metadataEnabled` is true. A provider can implement `defaultEnabledFor(itemType, kind)` to return a boolean synchronously for new libraries. Undeclared providers start unchecked. Existing libraries follow their saved choices and the global metadata configuration.

The optional `mediaFrames` capability exposes the types in `@mediamanager/plugin-sdk/metadata/frames`. Open a source with `await mediaFrames.open(item.Id, signal)`. A matching file version yields stream and attachment descriptors. Use the descriptor's `ordinal` to request a video frame, embedded image or attachment. Video offsets use 100 ns ticks. The host resolves the original stream index, selects the VFS input and releases its lease on success, failure and cancellation.

```ts
const source = await mediaFrames.open(item.Id, signal);
const video = source?.MediaStreams?.find(stream => stream?.Type === 'Video');
if (!source || !video) return null;
return source.extract({ kind: 'video', ordinal: video.ordinal, offset: 100000000n }, signal);
```

The returned image contains `bytes` and `mimeType`. An aborted open signal also revokes subsequent extractions from that source. Disabling or replacing the plugin revokes all its frame handles and waits for pending operations to release their inputs.

## Local image discovery

Register a `localImage` provider to recognize artwork alongside media or in the server's metadata directory. Discovery runs during local image validation, including refreshes of locked items. Providers run in ascending integer `priority` order, with a default of zero. Equal priorities preserve registration order. The server validates existing artwork and merges the discoveries in that order.

```ts
await context.register('localImage', {
  priority: -1,
  async discover(view) {
    if (view.item.Type !== 'Movie' || !view.item.SupportsLocalMetadata) return [];
    const files = await view.list('media');
    const file = files.find(entry => entry.kind === 'file' && entry.name === view.item.stem + '.cover.jpg');
    return file ? [{ file, type: 'Primary' }] : [];
  },
});
```

`view.list` accepts `media` for the containing media folder, `parent` for the file's parent, `series` for the parent series or `internal` for this item's internal metadata folder. It returns frozen directory and image entries in enumeration order. Pass an observed directory entry to list its immediate children. Return the original file objects with native image types such as `Primary`, `Thumb` or `Backdrop`. Copies, paths, directory selections and entries from prior calls are rejected. The server owns storage paths and retains file metadata for the merge. The signal and listing capability expire when discovery returns, the refresh is cancelled or the plugin is retired. See the [local image provider](../../plugins/local-images/index.ts) for season, episode, album and movie conventions.

## Domain capabilities

The host provides mapped file operations through `fileSystem` and separate access to metadata and source media through `metadataFiles`. A resolved identity is an access path. Storage adapters, mount registries and service shutdown belong to the host.

Ordinary calls resolve the active mount on each use. For a state spool that outlives one call, use `ownStorageDirectory(fileSystem, root)` from `@mediamanager/plugin-sdk/storage/ownership`. Use the returned `fileSystem` for every operation on the spool, including removal. Await `close()` in `finally` after draining readers. The host keeps the original mount alive and releases outstanding directory leases when the plugin stops.

Library maintenance queries return bounded batches. Release each batch with `await batch.state.dispose()` in a `finally` block. Release the reader returned by `liveTv.admitRead()` after reading its tuner configuration. The host revokes outstanding readers when the activation ends or the server finishes draining tuner operations. Pending reads cannot return settings after revocation. Acquire a new reader from the new activation. Cache maintenance has no tuner configuration access.

Metadata importers can use `userData.readTransient` and `userData.mutate(userId, item, change, 'Import')`. The callback receives a private copy of `Played`, `PlayCount` and `LastPlayedDate`. The host commits those fields together and emits the user data event. Throwing from the callback rolls back the import.

Use the `userData` capability provided to the current activation. Retirement rejects further calls with `AbortError`, rolls back imports still inside the transaction and drains pending operations before replacement. Previously committed history is preserved. Cache maintenance outside an activation has no user data access.

Provider maintenance uses `library.queryProviderItemsBatch` and `library.queryProviderSeriesMaintenanceBatch`. Release each page with `await batch.state.dispose()` in a `finally` block. The host also releases abandoned pages and pages delivered after retirement. The activation signal cancels recursive `validateChildren` calls alongside the caller's signal. Only the automated validation options declared in the SDK reach the scanner.

## Series metadata and virtual children

An active provider can use `seriesLifecycle.load(series)` to read a series and enumerate its descendants. Use `for await` over `(await state.recursive()).pages()` and `withItemAtOrdinal` for one-based lookups. Keep a second sequence with `state.createItemSequence()` when your pass creates new items that must retain their native state across pages. Capture each item with a positive bigint ordinal. Close each sequence you create, then the series state, in `finally`. Closing the state also releases any remaining cursors and sequences.

Use `itemCreation.withItem(item, operation)` to hold a native item during creation. `createItems` commits independently of a later nested season refresh. To edit an existing item, use `loadContext.withContext(item.Id, { draft: item, includeChildren: false }, operation)`. The callback receives the live draft, `save(reason, { signal })` and `savePrimaryIfMissing(url, { signal })`. Await each write in order. The latter returns false if a primary image is already present. The host owns the original path scope, saver validation, repository and image publication. Write functions expire when the callback completes. Inactive package maintenance cannot use these capabilities.

## Metadata context providers

A `context` extension receives a read-only item and stream projection. It can contribute additional copies when the server saves local backdrops. Return forward-slash relative paths with the original extension. The host resolves them beneath the image folder, combines contributions in registration order and removes duplicates.

```ts
await context.register('context', {
  enrich({ item }, { signal }) {
    signal.throwIfAborted();
    if (item.Type !== 'Movie') return;
    return {
      extraImagePaths: ({ index, extension }) => ['art/backdrop' + index + extension],
    };
  },
});
```

The callback runs synchronously at image save time. Disabling or replacing the plugin revokes its previous contributions, including those held by a pending refresh.

## Search providers

Register a search index with `context.register('search', provider)`. The plugin
can implement a synchronous `canSearch(query)` to decline a request. Its
`search(query, signal)` returns an iterable or async iterable of local catalog
IDs and finite scores. An asynchronous cursor may also be acquired by promise.

```ts
import type { PluginActivationContext } from '@mediamanager/plugin-sdk/plugin-context';
import { index } from './catalog-index.js';

export async function activate(context: PluginActivationContext) {
  await context.register('search', {
    name: 'Catalog index',
    priority: 10,
    canSearch: query => query.searchTerm.trim().length > 1,
    async *search(query, signal) {
      for await (const hit of index.find(query.searchTerm, { limit: query.limit, signal })) {
        yield { ItemId: hit.catalogId, Score: hit.relevance };
      }
    },
  });
}
```

The detached query contains the search term, the viewer's ID or a null viewer,
parent ID, included and excluded item types, media types and candidate limit.
The items endpoints request three times the page limit. Search hints use the
requested limit directly. Both default to 100. Lower priority numbers run
first for ties. Searches run concurrently and duplicate IDs retain their best
single-precision score. A failed provider contributes no partial results.
Release resources in a generator's `finally` block and observe the signal
during I/O. The host can stop reading at the limit or when the plugin stops.

The server checks library access and filters in PostgreSQL before choosing
between external results and built-in search. It projects the native item and
hint responses itself. Search providers receive no database handles, session
tokens, paths, policy records or authority to publish synthetic items.

## Keeping a search index current

Register a `libraryObserver` for catalog changes. A new activation starts with a reset after the plugin is admitted and the library is ready. This example indexes film titles. A search provider can return matching IDs from this map. The server still checks the current user's scope for each result.

```js
let titles = new Map();
await context.register('libraryObserver', {
  async onLibraryChanged(event, { read, signal }) {
    const types = ['Movie'];
    if (event.kind === 'reset') {
      const next = new Map();
      let afterId;
      do {
        const page = await read({ types, afterId, limit: 128 });
        for (const item of page.items) next.set(item.id, item.name);
        afterId = page.nextAfterId;
      } while (afterId);
      signal.throwIfAborted();
      titles = next;
      return;
    }

    const ids = [...new Set(event.changes.map(change => change.itemId))];
    const page = await read({ ids, types });
    signal.throwIfAborted();
    for (const id of ids) titles.delete(id);
    for (const item of page.items) titles.set(item.id, item.name);
  }
});
```

The callback runs outside the writing transaction. It receives ordered batches of at most 128 changes. Each change includes its kind (`added`, `updated` or `removed`), compact item ID, parent ID, item type and numeric update reason where available. Treat changes as invalidations. A read returns the current committed records, so an ID can already be gone or have a newer title. Replacing a batch by ID also removes stale entries after a type change.

`read()` uses ascending item IDs and projects only identity, parent, type, name, original title, production year and external IDs. Supply one to 128 IDs for a direct lookup, or use `afterId` and a page size from 1 to 128. Both accept an optional list of item types. Await one page at a time inside the callback. Its signal aborts on return, retirement and shutdown. Reads have server-wide catalog visibility. Never expose the index directly to a user.

Each observer runs independently. Slow observers receive a fresh reset if more than 512 changes accumulate. Reset reasons are `activation`, `overflow` and `failure`. Writes during a rebuild queue for a later batch. A failed incremental update requests a rebuild. If that rebuild fails, the next change triggers another repair. A re-enabled plugin always starts from the catalog again.

## Similar item providers

Register a `PluginSimilarProvider` from `@mediamanager/plugin-sdk/plugin-context`. Choose one operation per registration. A local provider can return existing library items identified by `Id` from `getItems`, select catalog candidates with `select`, or supply movie weights with `movieRanking`. A remote provider implements `getReferences` and returns external identifiers. Configure its name in the library's similar item providers to enable remote lookup. The server resolves identifiers against the catalog and checks viewer access before returning results.

Both `getItems` and `getReferences` receive a detached seed, a query and an `AbortSignal`. The query includes the requested limit, fields, exclusions and the viewer's `Id` when available. They may return a synchronous iterable, an async iterable or a promise of either. Pass the signal to upstream work and release cursors in `finally`. The server returns unfinished iterators on cancellation and deactivation, including cursors opened after the operation was cancelled.

```ts
await context.register('similar', {
  kind: 'remote', name: 'Film recommendations', itemTypes: ['Movie'],
  cacheDuration: 3_600_000,
  async *getReferences(item, query, signal) {
    const id = item.ProviderIds?.Catalog;
    if (!id) return;
    for await (const film of catalog.related(id, { limit: query.limit, signal })) {
      yield { ProviderName: 'Catalog', ProviderId: film.id, Score: film.score };
    }
  },
});
```

The host assigns a cache directory for each installation. The optional remote `cacheDuration` is a number of milliseconds or a function that returns one. Omit it or return `null` to skip saving new results.

A local `select` callback receives the same inputs plus `query.enableExternalContent`. Return a `PluginSimilarSelection` or `null` to skip this seed. The seed includes `IsMovie` and `IsSeries` for broadcast programs. The server binds the seed's genres and tags, caller exclusions, limit and viewer access to its catalog query. Providers can request artist exclusions or grouping by metadata key.

```ts
await context.register('similar', {
  kind: 'local', name: 'Related shows', itemTypes: ['Series', 'LiveTvProgram'],
  select(item) {
    if (item.Type === 'LiveTvProgram' && !item.IsSeries) return null;
    return { itemTypes: ['Series'], matchGenres: true, matchTags: true };
  },
});
await context.register('similar', {
  kind: 'local', name: 'Related films', itemTypes: ['Movie', 'Trailer'],
  movieRanking: { genre: 8, tag: 4, studio: 3, director: 30, cast: 10, candidateMultiplier: 3 },
});
```

Declare `Movie` and optionally `Trailer` for a `movieRanking` registration. Weights must be integers from 1 to 1000. The `candidateMultiplier` sets the shortlist size as a multiple of the requested limit and must be an integer from 1 to 16. The server snapshots the weights at registration. It uses the first active movie ranking for the similar-to-played and similar-to-liked shelves in `/Movies/Recommendations`. With no ranking registered, the director and actor shelves remain available.

## Library item resolvers

Register an `itemResolver` to recognize files and directories during a library scan. Each resolver declares a local ID, the existing Jellyfin library item types it can create and an optional set of collection types. Include `null` to handle mixed libraries. Lower priorities run first. The default priority is zero. Within each phase, equal priorities retain registration order.

```ts
import type { PluginActivationContext } from '@mediamanager/plugin-sdk/plugin-context';

export async function activate(context: PluginActivationContext) {
  await context.register('itemResolver', {
    id: 'editions', types: ['Book'], collections: ['books'],
    resolveFile({ candidate }) {
      const match = /^(.+) - issue ([0-9]+)\.cbz$/iu.exec(candidate.name);
      if (!match) return;
      return { type: 'Book', primary: candidate, name: match[1], indexNumber: Number(match[2]), mixed: true };
    }
  });
}
```

Batch hooks (`resolveMultiple`) see the available siblings first. The first nonempty array of claims wins. The server passes every unclaimed sibling to `resolveFile` or `resolveDirectory`. Single path lookups use only the single-item hooks. Return `undefined` or `null` to defer. Return `{ withhold: true }` from a single-item hook to protect an uncertain observation from reconciliation.

Use the **same entry objects** from `candidate`, `entries` or `await children(candidate)`. A claim consumes its primary and any optional `itemSource`. The latter must come from a complete, filtered child observation of the primary directory. List additional siblings in `consume`. Set `traverse: true` only for a physical directory yielding a folder item. Paths, storage versions, ownership, database IDs and media type selection stay with the host. A snapshot with `complete: false` cannot establish that an absent file was removed.

Finish child reads before returning and observe `signal`. Entries and directory access expire after each invocation. A rejected or invalid result aborts the directory observation. Disabling a package cancels its pending hooks and discards results from any scan still using the replaced chain. The independent `book-items` package exercises the same API as installed plugins.

## Playback notifications

Register a `playbackObserver` to receive successful session reports in the order the server emits them. For example, an activity plugin can enqueue its own record after a completed playback.

```ts
await context.register('playbackObserver', {
  async onPlayback(event, { signal }) {
    if (event.phase !== 'stop' || !event.completed || !event.itemId) return;
    await recordCompletion(event.itemId, event.userIds, event.timestamp, signal);
  },
});
```

Each immutable `PluginPlaybackEvent` contains the phase (`start`, `progress` or `stop`), UTC timestamp, session ID, participating user IDs, library item ID and type, position and runtime in 100 ns ticks as `bigint`, pause state and automatic progress flag. Unknown items and times use `null`. Completion is available on stop only. The host excludes user profiles, credentials, client media payloads and filesystem paths.

Each registration processes one callback at a time outside the reporting transaction. Errors go to server diagnostics. The server buffers up to 256 waiting events per registration. During overload it drops older progress reports for that session first, favors playback boundaries and reports loss. Use this feed for live observation. It has no durable delivery guarantee. Disabling or replacing the plugin cancels the signal, discards pending messages and waits for the current callback to settle.

## Recording metadata

Register a `recordingNfo` provider to render DVR sidecars when the administrator enables `SaveRecordingNFO`. The timer and guide fields in `PluginRecordingMetadata` are immutable snapshots. They exclude recording paths, artwork locations, private credentials and storage handles. `createdAt` is an ISO 8601 UTC timestamp shared by providers for this publication attempt.

```ts
import type { PluginActivationContext } from '@mediamanager/plugin-sdk/plugin-context';
import { escapeXml } from '@mediamanager/plugin-sdk/core/xml';

export async function activate(context: PluginActivationContext) {
  await context.register('recordingNfo', {
    priority: 10,
    render({ series, program, timer }, { signal }) {
      signal.throwIfAborted();
      if (series || !timer.Tags?.includes('Sports') || !program.Name) return;
      return { recording: '<movie><title>' + escapeXml(program.Name) + '</title></movie>' };
    },
  });
}
```

Providers run in ascending integer priority, then registration order. The default priority is 0. The bundled NFO package uses 100. Returning `undefined` lets the next provider try. A successful response owns both sidecars for this attempt. Use a `movie` root for standalone recordings. For series return an `episodedetails` recording and optionally a `series` document rooted at `tvshow`. Each string may occupy up to 4 MiB in UTF-8. Both documents are checked before either is published. Invalid output fails the attempt. The host chooses destinations and exclusively creates missing sidecars through the recording's active storage mount. Existing files are preserved. Pass the supplied signal to asynchronous operations so cancellation and plugin shutdown can finish promptly.

## Reading archive entries

The optional `archives` capability opens the original media of a metadata item through the host's storage mapping. Pass the item supplied to your provider and the operation signal. Set `zipOnly` when the container format requires ZIP. The host applies its archive size, entry count, decoder time and worker limits. Import the types from `@mediamanager/plugin-sdk/storage/archives`.

```ts
const archive = await archives.open(item, { signal, zipOnly: true });
try {
  const entry = archive.findEntry('META-INF/container.xml');
  if (entry) return await archive.read(entry, { signal, maxBytes: 16 * 1024 * 1024 });
} finally {
  await archive.close();
}
```

Each entry belongs to a single open reader. The reader also provides `entries` in original order and a copy of the archive comment. Closing the reader is idempotent. Cancellation and plugin shutdown revoke open handles and release the underlying worker and temporary files.

## Dashboard pages

Register a public static page from the plugin entry. The server supplies the same stable `context.guid` as the catalog's `guid`, the installed plugin's `Id` and the page's `PluginId`. Use `context.id` for the package identifier and `context.guid` for HTTP configuration calls. Jellyfin Web discovers the page through `GET /web/ConfigurationPages` and loads `GET /web/ConfigurationPage?name=ExampleSettings`. Register the main HTML page first, before scripts and styles.

```js
import { readFile } from 'node:fs/promises'

export async function activate(context) {
  await context.register('configurationPage', {
    name: 'ExampleSettings',
    displayName: 'Example settings',
    enableInMainMenu: true,
    menuIcon: 'settings',
    isMainConfigPage: true,
    content: (await readFile(new URL('./settings.html', import.meta.url), 'utf8'))
      .replace('{{pluginGuid}}', context.guid)
  })
  await context.register('configurationPage', {
    name: 'ExampleSettings.js',
    contentType: 'application/javascript',
    content: await readFile(new URL('./settings.js', import.meta.url), 'utf8')
  })
}
```

In `settings.html`, use a page container such as `<div data-role="page" data-controller="__plugin/ExampleSettings.js" data-plugin="{{pluginGuid}}"></div>`. Export a default controller class from `settings.js`. Its constructor receives the page element and route parameters. Read settings on `viewshow` with `ApiClient.getPluginConfiguration(view.dataset.plugin)`. Save the edited object with `ApiClient.updatePluginConfiguration(view.dataset.plugin, value)`. Bundle the controller in a single module for isolated clients.

The `PluginConfigurationPage` type is exported from `@mediamanager/plugin-sdk/plugin-context`. The default content type is `text/html`. Set `contentType` explicitly for JavaScript or CSS. Each resource must have a unique case-insensitive name. Names are reserved during activation and released on failure, disable, replacement or uninstall. Resources become visible only after successful activation.

Keep credentials and private settings out of all page resources. Read and save configuration through the authenticated administrator endpoints `GET` and `POST /Plugins/{pluginId}/Configuration`. Emby menu flags affect discovery only.

Set `resourceOnly: true` on a controller or stylesheet to keep it out of the web menu. The public page URL still serves it by name. An isolated administrator client can discover every published resource for one installation with `GET /Plugins/{pluginId}/ConfigurationPages`. Only HTML entries with `ResourceOnly` set to false are editor links. Use the exact returned `Name` as the `name` query parameter on `GET /Plugins/{pluginId}/ConfigurationPage`. Both requests require administrator access and the query parameters `installedDigest` and `enabled` from the reviewed `NodePackage` in `GET /Plugins?includeNodeDetails=true`. On a 409 conflict, discard the editor and reload the installation before reading any more resources.

## Automatic plugin updates

`GET /Repositories` returns the saved list. Use `GET /Repositories?includeNodeDetails=true` to edit the effective catalog order. On servers with bundled packages the effective list includes `mediamanager://plugins/bundled` first by default. An explicit entry controls its name, position and enabled state. Saving the full list makes that entry explicit. Duplicate bundled entries suspend discovery and unattended updates from that location. Post the edited list with its `If-Match` header to the same URL. The two views use separate revisions.

The first enabled catalog describing a plugin supplies the package metadata. Versions sort newest first with repository order breaking ties. Reordering does not transfer an existing update authorization to another repository.

The `PluginUpdates` scheduled task runs at startup and once a day by default. Administrators can edit its triggers or run it on demand through Scheduled Tasks. Each plugin starts with automatic updates off. A package author cannot opt a server into running future code.

Review `NodePackage.updates` in `GET /Plugins?includeNodeDetails=true`. Catalog installations expose an opaque `source`, a sanitized `address` and the current authorization in `enabled`. Only a uniquely configured, enabled HTTPS, local file or bundled catalog can supply unattended updates. When the address is absent you can still withdraw an existing authorization. A direct installation from a package directory has no catalog.

To change the authorization, send `POST /Plugins/{pluginId}/UpdatePolicy` with `installedDigest` and `enabled` from the reviewed installation, `source` from its update policy, and the desired Boolean `autoUpdate`. Read the installation again after a change or an HTTP 409 conflict. The standard manifest endpoint reports `autoUpdate`.

The worker skips disabled installations and chooses the newest compatible version from the authorized catalog. It checks the catalog identity, release checksum, current installation and authorization before committing. Changing catalogs, switching to a directory installation or uninstalling clears the grant. A failed activation restores the prior release.

## Reviewing installed packages

For version-specific enable, disable and uninstall operations, pass both `installedDigest` and `enabled` from the reviewed `NodePackage` in the query. The host checks both inside the plugin queue, including when a package was replaced without changing its version.

For a repository installation, request `GET /Packages?includeNodeDetails=true` or the matching package detail with the same option. Each package includes its `NodePackage.id` and `NodePackage.retained`. Display the selected version's own `name` and `owner`. Different repositories may list the same ID under different names. Publisher names come from the repository.

Include the selected `assemblyGuid`, `version`, `repositoryUrl` and release `checksum` on `POST /Packages/Installed/{name}`. Use the version's name in the path and its owner as `catalogOwner` (including an empty string) to pin the reviewed attribution. When the package was absent at review time, add `installOnly=true` and the reviewed `retained` boolean. If true, tell the administrator that the reinstall will reuse saved settings and start disabled. For an update, send the reviewed `installedDigest` and `enabled` instead. The host rechecks the installation after downloading the candidate and before staging it. On HTTP 409, reload the installed package and the catalog before requesting a fresh confirmation. Clients that omit these conditions retain the standard install or replace behavior.

The default installation response is HTTP 204. Add `includeNodeDetails=true` to receive a receipt containing `id`, `guid`, `version`, `digest` and `enabled`. Compare these fields with the installed list before showing success. The receipt identifies the extracted package. An archive download has a separate checksum.

The extended catalog also returns each release's `source`, the identity of its exact repository. An update from the same source preserves its automatic update setting. Changing repositories disables automatic updates. A directory update removes the repository association. Show this outcome when requesting confirmation.

To bind an existing installation's update policy, include `installedSource` and `installedAutoUpdate` alongside `installedDigest` and `enabled`. Use the source and boolean from `NodePackage.updates`. When the installation has no repository, send only `installedSource=none` alongside the digest and enabled flag. Use query parameters on catalog updates and version operations, or JSON fields on a directory update. The server checks these conditions inside the mutation queue and returns HTTP 409 for a changed grant even when the package bytes are identical. Read back the source and automatic update setting after installation.

Directory inspection reports the npm `packageName`, whether the package and configuration owners match (`sameOwner`), the current `installedDigest` or `null`, the resulting `enabled` state and whether a previous removal left settings behind (`retained`). Do not offer installation when ownership conflicts. Include the inspected `retained` boolean together with `checksum` on `POST /Plugins/Install` to reject a change from a fresh install to a reinstall. A reinstall keeps the old settings and starts disabled.

Administrator reads of `/Plugins/{pluginId}/Configuration`, `/Repositories`, `/System/Configuration` and its named settings pages return an `ETag` header. Merge edits into the returned document and post it to the same route with that tag in `If-Match`. The server compares the selected document in the write queue. The plugin configuration tag also changes when the package or its enabled state changes. HTTP 412 means the selected version no longer matches. Read it again before submitting further edits.

For tuner, listings and channel mapping changes, use the tag from `GET /System/Configuration/livetv` on the individual `/LiveTv/TunerHosts`, `/LiveTv/ListingProviders` or `/LiveTv/ChannelMappings` request. The server checks the tag before validation and again before publishing the edit. The same condition applies to source deletion. Repeating an identical channel assignment toggles the mapping off, so reload the effective mapping after an interrupted request.

To cancel only your own installation attempt, supply the package's `assemblyGuid` and a fresh nonempty GUID as `installationId` when posting to `/Packages/Installed/{name}`. Send that same `installationId` on `DELETE /Packages/Installing/{packageId}`, where the path contains the package GUID. HTTP 409 on the cancellation means the selected attempt is no longer active. The install response determines whether the operation completed before cancellation.

### Live TV guide setup

A listings provider can register an HTML page and an AMD controller for the Emby Web setup wizard. Use `context.register('configurationPage', ...)` with `resourceOnly: true` on both resources to keep them out of the general settings list. Reference the controller from the page with `data-controller="__plugin/your-controller.js"`. Set `setupPage` on the `listings` extension to the exact registered HTML name. The host resolves the active provider and page under the same plugin owner. Deactivation withdraws both the editor and its entry in `GET /LiveTv/ListingProviders/Available`.

The resources are public. Use the current administrator session to load settings and save one provider through `POST /LiveTv/ListingProviders?ValidateListings=true`. Keep unrelated tuners and existing channel mappings intact. See the [XMLTV editor](../../plugins/xmltv/setup.ts) for the complete lifecycle.

### Guide artwork

Declare `artworkHosts` as DNS names. Each includes its subdomains. The first active provider of a listings type owns its configured accounts. The host gives `downloadArtwork(url, accounts, request)` detached copies of those accounts and a single read of the original public address. Set `artworkCredential` to a query parameter name to remove previous credentials from guide entries. Supply the current value only to `request.download(value, request.signal)` over HTTPS. The host strips that value on redirects, limits response bytes, verifies image signatures and isolates cached data by activation.

Return the image from `request.download` unchanged. A JSON error response supplies `status` and `json` with a 64 KiB limit. Translate it into a provider error without exposing credentials. Use `canDownloadImage`, `reportImageSuccess` and `reportImageFailure` to track quota and rejection state. A true failure result removes the rejected image from the guide. Own caches with `context.own` and release them when disabled. See the [listings contract](../../src/plugins/listings-provider-types.ts) and [Schedules Direct provider](../../plugins/schedules-direct/provider.ts).

The catalog identifies Node packages by `mediamanager.id` and skips entries that contain only Jellyfin .NET metadata. The installer checks that the package ID and version match the repository entry. To specify a minimum server version, set `targetAbi` (for example, `13.0.0.0`) in the repository's version object and in the package's `mediamanager` object.

## Manage repositories and plugins

| Task | Administrator API |
| --- | --- |
| Configure repositories | Read the list with `GET /Repositories`. Send the complete array of `Name`, `Url` and `Enabled` entries to `POST /Repositories` to save it in `system.xml`. Set `Enabled` to `false` to hide a repository's packages. The built-in repository URL is `mediamanager://plugins/bundled`. |
| Install a plugin | Find compatible versions with `GET /Packages` or `GET /Packages/{name}`. Install with `POST /Packages/Installed/{name}`. Pass `assemblyGuid`, `version`, `repositoryUrl` and the selected release's `checksum` to require a unique match with the reviewed SHA-256. Cancel an installation by GUID with `DELETE /Packages/Installing/{packageId}`. |
| List installed plugins | By default, `GET /Plugins` returns the Jellyfin list with each plugin's GUID `Id` and `Version`. Use `?includeNodeDetails=true` to read the installed `NodePackage` fields `id`, `version`, `digest` and `enabled` without configuration. |
| Review a server directory | Send `{ "path": "..." }` to `POST /Plugins/Inspect`. The server validates and hashes the package without importing it. Review its identity, version, owner, target ABI, compatibility and digest before authorizing trusted code. |
| Install or update from a directory | Send `path` and the reviewed `digest` as `checksum` to `POST /Plugins/Install`. For an update, send those fields plus the installed package's `installedDigest` and `enabled` to `POST /Plugins/{slug}/Update`. The server stages the verified bytes and preserves the existing configuration and enabled state on update. |
| Clear one plugin's cache | Call `DELETE /Plugins/{slug}/Cache?installedDigest={digest}&enabled={enabled}` with the installed package's current values. |
| Enable, disable or uninstall a plugin | Use the plugin's GUID and version with `POST /Plugins/{pluginId}/{version}/Enable`, `POST /Plugins/{pluginId}/{version}/Disable` or `DELETE /Plugins/{pluginId}/{version}`. |

After a conflict (HTTP 409), reload the installed list and review the package again. You can also manage packages from local directories by slug. Run `npm run plugins -- list` to see the extended list. [Plugin CLI](../../tools/plugins.ts)

## Publishing a settings editor

Declare an optional nonempty `mediamanager.settings` array in the package manifest. This example uses a switch, an integer and a masked credential.

```json
{
  "id": "downloads",
  "name": "Downloads",
  "entry": "index.js",
  "settings": [
    { "id": "Enabled", "label": "Download artwork", "kind": "switch" },
    { "id": "Parallel", "label": "Concurrent downloads", "kind": "number", "integer": true, "min": 1, "max": 8 },
    { "id": "Credential", "label": "Access code", "kind": "secret" }
  ]
}
```

The `PluginSetting` type is exported from `@mediamanager/plugin-sdk/plugin-context`. Each field needs a unique identifier beginning with a letter, a label and a kind. A description is optional. Identifiers may also contain digits, underscores and hyphens. The host rejects duplicate identifiers, `constructor`, `prototype`, unknown field attributes and invalid bounds or choices during package inspection.

Use `text` for strings, optionally with `multiline`. Use `switch` for booleans and `number` for finite values with optional `integer`, `min` and `max`. Both `select` and `multiselect` require a nonempty `options` list of unique string values paired with labels. The latter saves an array of distinct values. Use `json` with `shape` set to `array` or `object` for structured values. Set `nullable` on text, secret or JSON fields to accept null.

Labels, option labels and descriptions accept a string or a map keyed by canonical BCP 47 locales. Include `en-US` as the fallback in each map. Keep package copy separate from host translation keys.

For a single account, declare a `text` field with `editor` set to `user`. Administrators select a user by name from the current server. The field stores the user ID, or an empty string when the selection is cleared. Set `nullable` to accept a null initial value. An unavailable account can be retained during unrelated edits. Omit `multiline` for this control. Account selection is available to package settings only.

An array can opt into a specialized editor. Set `editor` to `media-folders` for a library picker backed by the server's media folders. Each new selection saves a 32-digit hexadecimal library ID. Unrecognized existing strings and null entries survive unrelated edits. Use `http-origins` for a list of HTTP or HTTPS origins without credentials, paths, query strings or fragments. The client presents one origin per line. Use `http-hosts` for a list of hostnames, IPv4 addresses or bracketed IPv6 addresses. The editor accepts one host per row without credentials, ports or paths. These editors exchange arrays through the regular configuration endpoint. Storage instance declarations support the two HTTP editors. The library picker requires a catalog and is only available to package settings.

Provide defaults in your activation result and validate application-specific constraints in `validateConfiguration`. For example, the following module exposes the three settings above.

```js
export function activate(context) {
  const configuration = { Enabled: true, Parallel: 2, Credential: '', ...context.getConfiguration() };
  return { configuration };
}
```

Every declared field must have a valid value when active. Only declared keys contribute inherited defaults to the configuration response. Disabling a package leaves its stored settings available. The editor can display inherited values again after activation. In a full document update, echoed inherited values remain inherited so future defaults still apply.

Active packages with their own configuration store also expose `NodePackage.overriddenSettings` to administrators who request Node details. It lists only declared field IDs that have a stored value. To resume inheritance for one of these fields, omit that property from the full configuration document and save it with the current ETag. Preserve every other property, including private ones. Verify after reloading that the field has disappeared from the override list. A credential set to an empty string remains an explicit choice. Disabled packages and named server configuration stores do not advertise this operation.

An administrator can obtain the field declarations from `GET /Plugins?includeNodeDetails=true` under `NodePackage.settings`. Keep credentials and defaults out of these public package declarations. Read the current document at `GET /Plugins/{pluginId}/Configuration`. Verify the selected package's digest and enabled state before and after the read. Preserve any extra stored properties when editing. Submit the document to `POST /Plugins/{pluginId}/Configuration` with its strong ETag in `If-Match`. Reload and reconcile the draft after a 412. A secret field masks input in the editor. Its value is still available to authorized administrators through the configuration endpoint, so protect the connection and redact logs.
