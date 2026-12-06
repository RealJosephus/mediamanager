# Warm item deletion

The Windows recorder runs `LibraryManager`, `ItemPersistenceService` and the
repository mapper with EF and SQLite. Sixteen cases delete a playlist's owned
Audio, Video, Folder or physical MusicArtist row and attempt a second deletion
with source removal enabled or disabled. Eight further cases create the owned
item through `LibraryManager.CreateItem` before deletion.

Each capture includes all 72 `BaseItems` columns before and after each step,
links, file hashes, cache lookups, provider and persistence calls, and
`Removed` events. Cold rows start outside the cache. Warm Video, Folder and
MusicArtist entries survive removal of their SQL rows until logical deletion
runs the file, provider and event callbacks and evicts them. Audio bypasses
the cache.

The driver controls paths, collection lookup, external cleanup markers and
selected static collaborators. It projects paths to `$STATE` and reserializes
`Data`. The PostgreSQL and VFS tests check the initial state before mutation
and exercise `CreateItems` and `SaveItems` for newly created items.

`provenance.json` identifies the inputs, driver, project, README, loaded DLLs,
SDK host, build audit and byte-identical repeat captures. It records
`candidateVerified=false` and `completeBuildInputClosure=false`.

To repeat the capture, build `Oracle.csproj` in a fresh directory. Run
`Oracle.dll` with `input.json`, a new `native.raw.json` path and an empty
state directory.
