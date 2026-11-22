# Consumer readers and date roundtrips

The fixture loader verifies recorded bytes, source files, the oracle, runtime and loaded assemblies against their digests. If a recorded source path moved, set `MEDIAMANAGER_RECORDED_SOURCE_ARCHIVE` to a directory of files named by SHA-256. The provenance fields `candidateVerified: false` and `phaseAcceptance: false` apply to the original recording. [Fixture loader](fixture.ts)

| Contract | What the recording covers |
| --- | --- |
| Native and Node readers | Read password hashes, task JSON, configuration XML, subtitles and WPL/ZPL in both directions. JSON covers Int64, signed zero, seven-digit dates, null dictionaries, surrogate replacement and non-finite rejection. The 590 subtitle inputs include captured HTTP bodies and empty filtered documents that fail. Native XML reserialization drops unknown elements. The Node store preserves their namespace, attributes, text and order. [Reader tests](consumer-readers.test.ts) |
| Playlist layouts | The 24 PlaylistItemsProvider inputs cover linked children and all 72 mapper columns. WPL/ZPL travels from Node through PlaylistsNET, native reserialization and Node parsing, including duplicates and varied attribute order. These recordings cover sidecars and mapping. [Playlist provenance](fixtures/playlist-layouts/provenance.json) |
| Date exchange | Follow UserData through HTTP, PostgreSQL, SQLite export, native continuation and reimport. The designated .NET assemblies supply the expected UTC instant in each tested operating system and zone. The tests preserve seven fractional digits from request through readback. | [Roundtrip tests](date-roundtrip.test.ts) · [Current exchange](current-date-roundtrip.ts) |

For current delivery, exercise the HTTP endpoints. The HLS test runs pinned FFprobe with `-http_multiple 1` against actual manifests and segments. Compare packet and stream values, overlapping reads, response drain and cache removal. The lifecycle tests also cover cancellation, stop, close and strong or weak versions. [Images](../images/http.test.ts) · [Playback](../playback/http-native.test.ts) · [HLS](../playback/hls-http.test.ts)
