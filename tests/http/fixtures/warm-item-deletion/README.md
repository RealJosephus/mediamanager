# Warm item deletion over HTTP

Sixteen Windows cases remove a playlist-owned row, then send a single or
batch `DELETE` request to `LibraryController`. The cases cover cold and warm
Audio, Video, Folder and physical MusicArtist entries. Six warm requests
return 204 and complete cleanup and eviction. The other ten return 404.

The recorder runs MVC binding, formatting, exception handling and the library
manager with EF and SQLite. It controls the API-key principal, policy,
application paths, path protocol, collection lookup, external cleanup and
unused controller dependencies. The Node tests use PostgreSQL and mapped VFS
media.

Each case records the 72-column rows before and after each deletion, links,
file hashes, lookup and deletion calls, cache states and event order. The
driver projects the isolated root to `$STATE` and reserializes `Data`.
`normalize.js` replaces only validated unique W3C `traceId` values in the raw
body and parsed `jsonBody`. The comparison checks status, content type,
remaining body bytes, state, files and calls.

`provenance.json` identifies the inputs, driver, project, README, assemblies,
SDK host, build audit and two independent recordings. It records
`candidateVerified=false` and `completeBuildInputClosure=false`.

To repeat the capture, build `Oracle.csproj` in a fresh directory. Run
`Oracle.dll` with `input.json`, a new `native.raw.json` path and an empty
state directory.
