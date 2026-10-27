# Portable recording evidence

These recordings cover the directory monitor, UserView collages, XML prefixes,
the scheduler, splash screens, collection tasks and folder progress.
`tools/validation/recorded-input-sources.json` lists the logical path, byte
count, SHA-256, consumers and bundled file for each input. It also orders the
monitor and collage inputs and their three license files.

## Path conventions

Windows recordings use fixed roots so that drive letters, separators and path
lengths have the same semantics on every checkout. `X:/test-project` denotes
the workspace, `X:/baseline` and `X:/baseline-web` denote the reference trees,
and `X:/test-project-validation` and `Y:/test-project-validation` denote
separate capture locations. These are lookup keys. `recordedInputPath` matches
the path and digest together and resolves the matching bundled file.

Published checksums cover the files after path normalization. In the three
Windows assemblies the only changed bytes are the directory names in the
CodeView PDB paths. The original assembly checksums are listed below. The
test runner uses its configured .NET host and server build for execution.

| Captured file | SHA-256 before path normalization |
| --- | --- |
| Collage recorder | `3d80a4f533b6ce90253a450ee2d840c6f7f9ef8f3a452f0a810dd81217d85622` |
| Server assembly | `474c7c638fe93cc61f1a588849fb93c81a2927388f6f4cf19953b3a76e9deb26` |
| Directory monitor recorder | `da8531ca268ed46e0de457832d203a8e2b8a995a378773abc9bf06bdcd75794a` |

## Source and licenses

The server sources and assembly retain the GPL license in
`LICENSE-Jellyfin.txt`. `jellyfin-source-208c278b75ab.zip` contains all
2,620 files in the source manifest, including 19 modified files and one
added file. `jellyfin-source-package.json` links the archive, source manifest,
modification record, license, assembly and build receipt. The .NET host
license and third-party notices are in `LICENSE-Dotnet.txt` and
`ThirdPartyNotices-Dotnet.txt`.

## Rebuild the indexes

Run `node tools/validation/package-recorded-inputs.ts` from the repository
root. It checks each payload's size and digest, reviews JSON fields for
credentials, and regenerates `tools/validation/recorded-inputs.json` and the
two `required-inputs.json` indexes from the packaging plan.

To package the source archive, pass the build directory containing the
manifest and receipt to `tools/validation/package-jellyfin-source.ps1`.
The XML prefix records bind three source files to both recorded locations.
The historical inventory tracks the outstanding XML oracle assembly and
runtime inputs separately.
