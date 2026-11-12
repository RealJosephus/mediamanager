# Native extra discovery with ignore rules

The 14 cases run the designated Jellyfin resolver, refresh wrapper, item lookup,
and delete paths with real files and EF SQLite. The same native dot-ignore rule
handles root filtering and resolution. Tests cover ancestors, nearest rules,
negation, Unicode, UTF-16 BOMs, numbering, and nested mixed counts.

Ignored existing extras can lose their stored rows and instance files before
cancelled owner dispatch. The source remains on disk. The PostgreSQL comparator
checks selected columns, complete item data, retained media and state files,
cached lookup values, dispatch order, and events. Its controlled provider
records dispatch without saving.

The retained output uses native Windows path spelling. The fixture provenance
binds the declared source, oracle inputs, assemblies, and raw recording bytes.
To regenerate, call [recordOracle](../../../../tools/validation/oracle.ts)
with this directory's project, a new isolated output directory, and arguments
for the input file, an output JSON file, and a private state directory. Use a
fresh build of the [designated reference](../../../fixtures/jellyfin-reference/jellyfin-source-package.json)
and its matching platform runtime.
