# Browser validation

Run a focused test on the three CI platforms with the pinned Chromium build and a stopped Jellyfin SQLite input from the same run. For Emby, select `emby_web=true` in place of `web_clients=true` and use the Emby test path. Jellyfin serves the designated Web build on a separate origin. Emby uses the client captured from its official host for that run. [Workflow inputs](../../.github/workflows/ci.yml)

The server root redirects to `web/`. To enter a separately hosted client there, set `MEDIAMANAGER_WEB_CLIENT_URL` to its absolute HTTP or HTTPS entry URL before starting the server. Without this setting, `web` and `web/` serve the same public discovery JSON as `GET System/Info/Public`. Both Web entry paths also accept HEAD. Hosted Emby clients use the independent discovery resources at `web/manifest.json`, `web/index.html`, and `web/strings/en-US.json`.

```sh
gh workflow run ci.yml --ref main -f platform=all -f native_reference=true -f native_instance=true -f native_sqlite=true -f web_clients=true -f test_files=tests/web/jellyfin-backup.test.ts
```

| Client scenario | Evidence to check |
| --- | --- |
| Account administration | Create a viewer in Jellyfin Web, select a single library, rename the viewer and change download, transcoding, bitrate and session limits. Compare both profile requests with a fresh server read. Sign in from a new browser context and open a scanned film as the viewer. [User test](jellyfin-users.test.ts) |
| Jellyfin login and preferences | Follow the server redirect, sign in, save a preference, read the PostgreSQL row and reload after the client cache expires. Verify Brazilian Portuguese audio and Simplified Chinese subtitles, then select Traditional Chinese and reload. [Preference test](jellyfin-web.test.ts) |
| Library edits and restart | Favorite a scanned movie, mark it watched and add it to a playlist. After a fresh process starts on the same origin and the TTL expires, reopen both views in the same tab. Check playlist membership, complete UserData rows and the authenticated WebSocket. [Library test](jellyfin-media.test.ts) |
| DirectPlay and resume | Decode H.264/AAC, stop through the player and read the saved ticks. Resume must negotiate that position and decode past it. The fixture sets the resume range to 1–90% with a 30-second minimum duration. [Playback test](jellyfin-playback.test.ts) |
| Remote control | Pair the controller's cast, pause, resume and stop actions with the receiver's ordered WebSocket commands, decoded video, media URL, item/source IDs and persisted state. [Remote-control test](jellyfin-remote-control.test.ts) |
| Universal audio | Check the universal GET for the mono FLAC, HTTP 200/206, `audio/flac` and an advancing audio clock. [Audio test](jellyfin-universal-audio.test.ts) |
| Playlist playback | Compare ordered editable entries with the distinct items returned by the Jellyfin Web play button. Decode both tracks, check each playback report and verify persisted play counts. [Playlist test](jellyfin-playlists.test.ts) |
| Series | Search for a scanned show, inspect its season and mark the premiere watched. Reopen the series and verify Next Up, the remaining playback queue, decoded episode, stop report and saved watch state. [Series test](jellyfin-series.test.ts) |
| Collections | Create a collection from a movie, add another, remove the first and follow the remaining member back to its collection. Verify membership in both directions. [Collection test](jellyfin-collections.test.ts) |
| Photos | Open two scanned photos with and without download permission. Check image dimensions and the actual delivery route used by the slideshow. [Photo test](jellyfin-photos.test.ts) |
| SyncPlay | Join two signed-in viewers to one group. Play a movie, pause from the second window, seek while paused, resume, stop and leave. Check both players, group acknowledgements and final removal. [SyncPlay test](jellyfin-syncplay.test.ts) |
| Live TV | Open the M3U tuner channel from Guide. Check original stream bytes, decoded video, session reports and release on stop. Reopen as the same user and check channel rows and play count. [Live TV test](jellyfin-live-tv.test.ts) |
| Instance archive | As administrator, choose database and subtitles in the backup dialog. Check the create response options, successful list request and the archive path in the visible list. [Backup test](jellyfin-backup.test.ts) |
| Third-party plugin | Confirm installation of a local repository package in Jellyfin Web. Check its selected GUID, repository and version. Open Settings from the plugin detail page, load its module, edit one field and verify the saved object retains unrelated values. [Plugin test](jellyfin-plugins.test.ts) |
| Emby authentication, preferences and playback | Connect at `/emby` with touch enabled and legacy authorization disabled. Check discovery, authenticated Info/WS, PG device identity, capabilities and saved preferences. Search for a scanned movie, open details, toggle favorite and watched states, decode video and check progress and stop reports. The fixture user has Live TV disabled. [Emby test](emby-auth-info.test.ts) |
| Emby transcoding | Sign in as an administrator in a separate fixture. Check the visible software encoder, change downmix gain in the Web form, compare the native encoding settings and reload the page. The same-run manifest includes the hosted editor and its dependencies even when the worker omits them. [Dashboard test](emby-auth-info.test.ts) |
| Emby music | Play a scanned FLAC from Songs. Check the audio clock, session reports, play count and original bytes on the universal URL. Open Playlists and remove the second occurrence of the same track. Check its entry ID and the remaining stored link. [Music test](emby-auth-info.test.ts) |

The media fixture imports the stopped SQLite input into a private PG schema and scans the local library over HTTP. It repeats the frozen H.264/AAC tracks to at least 90 seconds, verifies packet payloads, order and timing against a shared video origin and hashes each container. A separate read-only namespace serves ancestor `.ignore` lookups. [Media fixture](web-fixture.ts)

Match reports to the client and media hashes. Emby capture also records the manifest, service worker, startup modules and served resources, including external Cast scripts. After a restart, correlate the UI, HTTP, WebSocket and PG observations with offline diagnostics. Reports redact credentials. Grant notifications only to the client origin when requested by the fixture.
