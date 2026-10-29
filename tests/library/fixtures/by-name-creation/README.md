# Genre and Studio creation

`Program.cs` runs the designated Jellyfin `LibraryManager.GetGenre` and
`GetStudio`, its actual item cache, `ItemPersistenceService`, EF SQLite and
directory creation in isolated instances. Each type has 15 independent cases:
creation, reuse, repeated lookup, replacement of another by-name type or a
Movie, wrong-type warm-cache repetition, Unicode and sanitized names, empty and
long names, ID configuration, an existing file, and a controlled save failure.

Every pre-action and resulting BaseItems row contains all 72 mapped columns.
The recording preserves return values, provider rows, directory existence and
timestamps, save calls and Added events. Application paths, virtual path
projection, collection membership and the save-failure injection are explicit
controls. `provenance.json` records source paths, assembly hashes and process
results for the .NET test run.

`../../by-name-creation.test.ts` seeds the independent constructor rows into
PostgreSQL and compares every resulting column, return value, provider, event
and failure prefix. It binds each system's directory times before replacing
them with clock markers for comparison. It also checks real PostgreSQL save
failure and retry, repeated reuse, and metadata junction refusal for both types.
The runtime HTTP Studio and Genre-menu fixtures cover their consumer flows.
