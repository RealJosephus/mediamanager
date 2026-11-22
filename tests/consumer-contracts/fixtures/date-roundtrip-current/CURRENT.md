# Current date HTTP and database exchange

The test runs the designated Native build, its initialized isolated instance,
and a separate production Node process for each database handoff.

The neutral input retains `date-295` (1990 explicit offset) and `date-296` (1900
unspecified local time). It adds UTC, positive and negative offsets, unspecified
local time, and minimum/maximum dates with seven fractional digits. A current
Native component records actual `JsonDefaults`, `UpdateUserItemDataDto` and
`DateTimeKindValueConverter` consumption. Kind names are diagnostic; the consumed
UTC value and complete precision are verified through real HTTP and persistence.

Native creates a real photo library and scans eight files to obtain the UserData
targets. Before every Native write batch, an actual authenticated WebSocket
reader connects using the initialized user's device. After HTTP write/readback,
it consumes `UserDataChanged` for all eight item IDs with their complete final
public UserData values, retaining raw messages. It closes the socket normally
before requesting Native shutdown. Scheduled-task idleness alone does not
establish completion of these asynchronous notifications; no fixed delay or
abnormal-exit exemption substitutes for receipt of the saved values.
Notification ownership follows the actual Native write batch. Native and Node
processes can occupy the same configured origin in successive handoffs; URL
equality does not identify the process that currently owns the listener.
For each declared Node
timezone (UTC, Taipei and Shanghai), the test imports the complete SQLite into a
fresh PostgreSQL schema and starts the production entry point in a separate
process with `TZ` explicitly supplied. HTTP reads the original Native state,
writes dates and a changed play count, then closes. A new PostgreSQL connection
and production process read the saved state before complete SQLite export.

The stopped private Native instance takes over the export, reads every saved
date, and continues through real HTTP with new 100ns UTC values, favorite state
and play count. Its stopped database is imported into another fresh PostgreSQL
schema and read through another production Node process. Every transfer compares
all business tables, insertion order, migration history and SQLite sequences;
the UserData values are also checked directly at each boundary. Source files
remain unchanged. Processes, ports and owned schemas must close cleanly.

The designated .NET assemblies produce the expected UTC value. On Linux and
macOS, a separate native process supplies the expected result for each requested
zone. On Windows, both runtimes use the runner's system zone for all three
requests. The independent local-date workflow also checks the Windows zones on
isolated runners. Each observation checks the complete timestamp through HTTP,
storage, cold readback and native continuation.
ISO trailing zeros are projected only after
preserving the complete raw HTTP body; no millisecond-only conversion is used
for assertions on stored or returned dates.

This is an eight-Photo UserData exchange scenario. It does not establish an
arbitrary library lifecycle, a full state package or release acceptance. The
required services are `dotnet`, `jellyfinDll`, `nativeInstance` and `postgres`;
GitHub Actions supplies `native_reference=true` and `native_instance=true` on
all three platforms. No machine timezone change is made.
