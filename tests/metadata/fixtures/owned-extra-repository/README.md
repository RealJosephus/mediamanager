# Repository saves for discovered extras

The 15 cases run the designated Jellyfin refresh wrapper and an independent
controlled provider that calls the real repository lifecycle over EF SQLite and
real files. Cases cover initial inserts, existing generated names, preserved
provider titles, UPDATE faults, cancellation before refresh and during a saver,
retained marker files, and partially committed sets of extras.

The PostgreSQL comparator checks saved ownership and ExtraType, complete item
data, file hashes, events, dispatch and saved timestamps. The controlled
provider serializes its work to match the synchronous native provider used in
the recording. Separate runtime cases exercise parallel provider ownership
and the full save lifecycle.

The retained output uses native Windows path spelling. The fixture provenance
binds the declared source, oracle inputs, assemblies, and raw recording bytes.
To regenerate, call [recordOracle](../../../../tools/validation/oracle.ts)
with this directory's project, a new isolated output directory, and arguments
for the input file, an output JSON file, and a private state directory. Use a
fresh build of the [designated reference](../../../fixtures/jellyfin-reference/jellyfin-source-package.json)
and its matching platform runtime.
