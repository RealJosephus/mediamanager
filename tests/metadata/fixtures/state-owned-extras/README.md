# Instance-owned Playlist and BoxSet extras

The 28 cases execute the designated Jellyfin refresh wrapper, file resolution,
dot-ignore rules, and item deletion over real files and EF SQLite. The
controlled provider records dispatch without saving. Cases cover both owner
types, initial and full refresh, local metadata, retained custom titles,
nested extras, missing extras, and cancellation.

The PostgreSQL comparator seeds the complete pre-refresh BaseItems and metadata
field frame. It checks the resolved owners, post-refresh state, selected columns,
complete item data, links, file hashes, lookup values, and dispatch. The
recorders compare fresh creation times with the observed file metadata before
normalization. A repeated capture has the same output bytes on each recording
platform.

Separate host cases exercise real WebDAV media and the first repository save,
including parent and owner relationships, cancellation, SQL failure, retained
source bytes, and per-item access bindings.

The retained output uses native Windows path spelling. The fixture provenance
binds the declared source, oracle inputs, assemblies, and raw recording bytes.
To regenerate, call [recordOracle](../../../../tools/validation/oracle.ts)
with this directory's project, a new isolated output directory, and arguments
for the input file, an output JSON file, and a private state directory. Use a
fresh build of the [designated reference](../../../fixtures/jellyfin-reference/jellyfin-source-package.json)
and its matching platform runtime.
