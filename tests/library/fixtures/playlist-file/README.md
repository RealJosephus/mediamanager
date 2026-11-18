# External playlist file oracle

The recorder runs `PlaylistManager` with PlaylistsNET 1.4.1. `provenance.json` records the source revision, input, C# driver, project, loaded assemblies and independent captures.

There are 34 writes, 51 Windows `Uri.MakeRelativeUri` path cases and 12 public mutation cases. Exact bytes include UTF-8 without BOM, CRLF, M3U final trim, PLS field order and WPL/ZPL attribute escaping. Duplicate and unresolved links, artist interfaces, null fields, Int32 duration saturation, malformed paths, percent escapes and XML errors remain observable. Mutation recordings retain committed/live state, the bytes before each repository call and after each queued ForceSave, repository failure and first/second/third synchronous file-write failure. Both implementations use the same fixed inputs.

The driver controls `ILibraryManager` lookups, repository responses and `IProviderManager.QueueRefresh`. The PostgreSQL foreign key requires an existing target, so the five-format persistence tests compare resolved links and their exact output. The manager cases cover unresolved links. Separate tests exercise XML and image saving, repository wiring, HTTP requests and isolated rclone WebDAV reads, writes, read-only access and failures.

The v5 and v6 recordings have identical bytes. `provenance.json` records both file hashes. To repeat the run, use a fresh output directory and the recorded DLL directory.

```powershell
& .tools/dotnet/dotnet.exe run --project tests/library/fixtures/playlist-file/Oracle.csproj -c Release -p:JellyfinDllDirectory=D:/isolated/pinned-dll -p:BaseOutputPath=D:/isolated/new-run/bin/ -p:BaseIntermediateOutputPath=D:/isolated/new-run/obj/ -- tests/library/fixtures/playlist-file/input.json D:/isolated/new-run/native.raw.json D:/isolated/new-run/state
```

The recording covers the Windows playlist manager and file operations. Its manifest records `candidateVerified=false`.
