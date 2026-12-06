# Native directory item deletion

Forty-one scenes run the actual frozen LibraryManager ResolvePaths, CreateItems and
DeleteItem, with real EF SQLite persistence and files. All 72 mapped columns,
full Data, original resolved/dispatch/row/link/file/cache/event/lookup fields,
AncestorIds and BaseItemProviders are retained. The PostgreSQL regression compares all 41 outcomes, including the six loaded
entities whose active disc type differs from the stored value.

Ordinary Movie/Folder and file-stack retention, two/three-version primary
promotion, missing-first/all alternate cleanup, alternate deletion, actual
source-directory deletion, recursive logical Folder descendants and descendant
SQL faults, channel source-delete suppression, null parent and notify=false are
recorded. Direct DVD/Blu-ray deletion covers Movie, MusicVideo and Video resolved
respectively from nested `VIDEO_TS`+VOB, `BDMV`, and direct `video_ts.ifo`.
`DeleteFileLocation=false` retains the complete source tree. With source deletion,
a direct disc returns its Path as the one required directory, while a multi-disc
item returns the primary disc's parent once; `AdditionalParts` are not individually
deleted. The outer directory, its sidecars, and every disc disappear while a sibling
outside that directory remains.

The six additional scenes mutate `Data.VideoType` and the already-loaded live
`VideoType` independently after `CreateItems`. Direct and multi-disc layouts each
cover persisted/live `Dvd`/`VideoFile`, `VideoFile`/`Dvd`, and `Dvd`/`BluRay`.
Deletion uses the active VideoType. When the loaded type is VideoFile, ordinary
video path selection applies. With a loaded disc type, a direct disc selects its
Path and a multi-disc title selects its containing directory. The test compares
media and metadata files, database rows, cache lookups and ordered events for
each variant.

Real phase snapshots freeze internal metadata cleanup, the required source attempt,
live Parent detachment, external cleanup, EF deletion, cache eviction and Removed
event order. Missing sources continue through the state deletion. A Windows
read-only file throws `UnauthorizedAccessException` and an exclusive lock throws
`IOException`; real recursive deletion may already have removed unblocked children,
while the DB row, cache, Parent and event remain untouched. A later injected EF
delete failure proves source/internal/external cleanup and live Parent detachment
are not compensated. All markers and media trees stay inside the verified sample
root. Native UTC-window dates are normalized after assertions; candidates use the
supplied clock.

Pinned `LibraryManager.cs:558-624,667-679,725-754` binds the ordering and type
boundary: every item removes its internal metadata before the required source
attempt, but only `Video` contributes trickplay/chapter/subtitle/attachment paths
to that early cleanup. The two Folder source-failure scenes therefore retain all
extracted-data markers while the internal metadata subtree is gone. Existing Video
failure scenes continue to prove those extracted paths are removed before the same
`IOException`/`UnauthorizedAccessException` boundary.

MovieResolver/FolderResolver, empty metadata saver/provider and collection
dispatch, empty media-source/channel-static-source dispatch, and
DeleteFromExternalProvider=false are explicit controls. The separate production
tests exercise real NFO save/SQL fault boundaries, ID-bound source access,
read-only mounts, source deletion failure and preflight scope guards.

The PostgreSQL checks resolve the authoritative VFS target before writing to
either volume. They cover direct and stacked directory sources, owned and
linked rows in the recorded shapes, read-only mounts and the original source
failure boundaries.

## Run the regression

Dispatch [Cross-platform validation](../../../../.github/workflows/ci.yml) with
`native_reference`, `native_instance` and `native_sqlite` enabled. Select
`tests/library/directory-video-delete-items.test.ts`,
`tests/library/general-leaf-deletion.test.ts` and
`tests/library/warm-item-deletion.test.ts`.
