# Playlist deletion oracle

The recorder calls `LibraryManager.DeleteItem`, `Playlist.LoadChildren`, `BaseItem.GetDeletePaths` and `ItemPersistenceService` with isolated Windows files and EF/SQLite persistence. `provenance.json` records the source revision, file hashes, input, driver, project, shared build properties, README, loaded DLLs and two independent captures.

The 30 cases cover managed and external files and directories, all five playlist suffixes, absent sources, database-only deletion, linked members, Parent/Owner relationships, warm and cold Video entries, cached logical children, null and physical parents, notification and caller cancellation, file cleanup and SQL failures. Each case records all 72 columns including `Data`, links and file hashes before deletion. It also records final rows, files, links, cache lookups and event order. Cold rows start outside the cache. An owned Video can remain cached after its SQL row disappears because eviction follows logical deletion.

The driver controls path reversal and expansion, provider collaborators and the extracted-data cleanup marker. Exclusive Windows file handles trigger filesystem errors. SQLite and PostgreSQL use separate failure triggers. The VFS tests use mapped media. The cancelled-caller case records completion of the synchronous `DeleteItem` call.

Independent v3 and v4 runs produced identical bytes. To repeat the run, use a fresh output directory and the DLL directory recorded in `provenance.json`.

```powershell
& .tools/dotnet/dotnet.exe run --project tests/library/fixtures/playlist-deletion/Oracle.csproj -c Release -p:JellyfinDllDirectory=D:/isolated/pinned-dll -p:BaseOutputPath=D:/isolated/new-run/bin/ -p:BaseIntermediateOutputPath=D:/isolated/new-run/obj/ -- tests/library/fixtures/playlist-deletion/input.json D:/isolated/new-run/native.raw.json D:/isolated/new-run/state
```

Separate tests cover playlist HTTP ownership and visibility, API keys, physical-parent user cleanup, queued XML completion, state-root, junction and D3 checks, and rclone WebDAV deletion. The capture records `candidateVerified=false`.
