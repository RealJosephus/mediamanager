# Official Emby home section observations

`reference.json` retains 64 unchanged home-section HTTP records from the
isolated official Emby 4.10.1.0 server in run 39472216867. Its source binds the
original package, capture producers, complete observations, actual identities,
package/runtime stability and private process/instance cleanup. Full logs and
receipts remain in the linked artifact. No server binaries or credentials are
included.

`model.json` adds the unchanged 12-record model capture from run 39475686291.
It distinguishes string SortOrder values (including numeric coercion), nullable
boolean strings, the supported query fields, monitor values, premium/refresh
metadata and nested Unicode/NUL text info, including a second actual restart.

The metadata consumer checks section configuration, names, queries, arrays,
ordering, mode filtering, generated identity relationships, user ownership,
copying, deletion and restart with real PostgreSQL and HTTP. The original
server adds a contextual UserId to newly saved in-memory section objects and
omits it after reload/copy; it is retained in these raw records for diagnosis.
The metadata comparison uses persisted layout fields. Expanded ParentItem
comparison covers identity, name, type and collection type.

Fixture identities are rebound only in user routes, section IDs, declared
parent/library references, move/delete IDs and copy target users. Names,
TextInfo, unrelated Query values and unknown content stay literal. The layout
consumer compares complete Content-Type parameters and checks the actual PG
layout after saves, copy and cold reload for absence of contextual UserId.

The HTTP test also consumes all 16 section item requests in `reference.json`.
It verifies status, content type, error text, page order, counts, item type,
duration, download permissions, user data and the local identity of each item.
The Emby server uses numeric IDs. The test rebinds those to the corresponding
library and track GUIDs in the PostgreSQL instance. Client rendering and other
item DTO fields require independent checks.

`section-items.json` contains all 47 section writes and 58 section reads from
the [official 4.10.1.0 capture](https://github.com/RealJosephus/mediamanager/actions/runs/51895124276)
in the section-items scenario. The export keeps each request and parsed
response, omitting duplicate JSON response text. The source binds the complete
observation file and the two producers. The movie fixture exercises catalog
classification only. It has no playable video stream.

The PostgreSQL replay maps the three libraries, their physical folders, five
media items, three selectors, both users and the generated section to local
identities. It compares page membership, order, counts, item and playback
state, errors, account isolation, permission changes and cold restart.
Random order depends on local identifiers, so the test checks the same
membership and requires a stable sequence across both pages and a repeat.

`positions.json` contains 69 requests from the [official 4.10.1.0 capture](https://github.com/RealJosephus/mediamanager/actions/runs/51899945207).
Successful reads retain the ordered section IDs. All writes retain their
original bodies, status, media type and response text. The replay rebinds
only the account and assigned section ID. It verifies adjacent and boundary
moves, noncontiguous selections, mixed-case, repeated and missing IDs, ignored targets,
errors without a partial save, and the final order after a cold restart.
