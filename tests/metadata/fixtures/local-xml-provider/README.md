# Collection and playlist local XML oracle

The recorder exercises the local XML parsers, providers and metadata merge methods for BoxSet and Playlist. `provenance.json` identifies the source files, loaded assemblies, driver, project, inputs and independent v9 and v10 runs. Both runs produced identical bytes. `native.json` includes a final newline and has its own checksum.

There are 46 neutral parser inputs for each of BoxSet and Playlist (92 results), 10 provider cases, 6 BoxSet merge cases and 5 three-call merge pipelines. The cases retain exact XML names, external-ID registry lookup, CLR trim, dates with 100 ns precision, Single numeric values, enums, people, tags, studios, links, shares and owner parsing. Malformed XML records partial assignments, look-ahead and subtree commit boundaries. Self-closing and explicit empty containers differ. The outer parser traversal checks for cancellation. DTDs are prohibited. The reader selects UTF-8 or the encoding indicated by the BOM.

Provider cases use actual `ManagedFileSystem` and `DirectoryService`: a path with an extension can still be a directory, missing XML returns no item, post-read XML errors propagate, and `HasChanged` uses a strict timestamp comparison without a one-second threshold. The external-ID registry and library/configuration responses are controlled. Numeric oracle projection widens Single to Double to retain its exact value; only the fresh MinValue DateCreated Kind is normalized in candidate projection. The comparison preserves each parsed date.

Pipeline cases reproduce the actual local merge, existing-metadata merge and final target merge with native flags. Default refresh replaces Playlist links and retains source duplicates. A non-replacing refresh can keep both raw-path and cached-ID keys for the same eventual member. BoxSet always concatenates source first and deduplicates, even when replacing. Internal DataPath children retain repository-owned links. Owner and OpenAccess retain the target values.

Candidate tests separately exercise production PostgreSQL/runtime and an actual isolated rclone WebDAV service. Logical directories write metadata to `playlist.xml`. XML savers resolve known ItemIds in a fresh bounded SQL batch; raw XML Path/LibraryItemId resolution occurs later in the repository, matching the native order. The original state-local integration deliberately uses a standalone item with no ParentId to isolate XML/merge/save. Later production tests add physically parented Playlist/BoxSet XML refresh; the separate `state-owned-extras` fixture freezes directory observation and selected owned lifecycle cases. This fixture covers local XML parsing and merging.

To repeat the recording, select a new output directory and the DLL directory listed in `provenance.json`.

```powershell
& .tools/dotnet/dotnet.exe run --project tests/metadata/fixtures/local-xml-provider/Oracle.csproj -c Release -p:JellyfinDllDirectory=D:/isolated/pinned-dll -p:BaseOutputPath=D:/isolated/new-run/bin/ -p:BaseIntermediateOutputPath=D:/isolated/new-run/obj/ -- tests/metadata/fixtures/local-xml-provider/input.json D:/isolated/new-run/native.raw.json D:/isolated/new-run/state
```

The recording covers parser, provider and merge calls on Windows. Its manifest records `candidateVerified=false`.
