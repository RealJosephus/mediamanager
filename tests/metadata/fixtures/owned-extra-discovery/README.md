# Owned extra discovery and refresh dispatch

The 18 cases execute the designated Jellyfin refresh wrapper, extra and audio
resolvers, individual item deletion, and EF SQLite with real files. The
comparator checks metadata locks, stable and full refresh dispatch, owner
assignment, missing extras, cancellation, persisted rows and complete item data,
file hashes, lookup values, and events. Custom provider titles survive, including
a title with a number beyond the generated range for the current candidates.

Cases cover ordinary video owners and Series, Season, MusicArtist, and MusicAlbum
directories. The single-item provider reports calls without saving. The
repository fixture covers writes by that provider. Candidate media uses Memory
VFS with controlled timestamps and PostgreSQL for persistence.

The retained output uses native Windows path spelling. The fixture provenance
binds the declared source, oracle inputs, assemblies, and raw recording bytes.
To regenerate, call [recordOracle](../../../../tools/validation/oracle.ts)
with this directory's project, a new isolated output directory, and arguments
for the input file, an output JSON file, and a private state directory. Use a
fresh build of the [designated reference](../../../fixtures/jellyfin-reference/jellyfin-source-package.json)
and its matching platform runtime.
