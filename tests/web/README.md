# Browser validation

Run a focused test on the three CI platforms with the pinned Chromium build and a stopped Jellyfin SQLite input from the same run. For Emby, select `emby_web=true` in place of `web_clients=true` and use the Emby test path. Jellyfin serves the designated Web build on a separate origin. Emby uses the client captured from its official host for that run. [Workflow inputs](../../.github/workflows/ci.yml)

The server root redirects to `web/`. To enter a separately hosted client there, set `MEDIAMANAGER_WEB_CLIENT_URL` to its absolute HTTP or HTTPS entry URL before starting the server. Without this setting, `web` and `web/` serve the same public discovery JSON as `GET System/Info/Public`. Both Web entry paths also accept HEAD. Hosted Emby clients use the independent discovery resources at `web/manifest.json`, `web/index.html`, and `web/strings/en-US.json`.

```sh
gh workflow run ci.yml --ref main -f platform=all -f native_reference=true -f native_instance=true -f native_sqlite=true -f web_clients=true -f test_files=tests/web/jellyfin-backup.test.js
```

| Client scenario | Evidence to check |
| --- | --- |
| Jellyfin login and preferences | Start at the backend root, follow the redirect to the verified official client, sign in through the visible form, save a preference, read the PostgreSQL row and reload the form after the client's cache TTL. [Preference test](jellyfin-web.test.js) |
| Library edits and restart | Favorite a scanned movie, mark it watched and add it to a playlist. After a fresh process starts on the same origin and the TTL expires, reopen both views in the same tab. Check playlist membership, complete UserData rows and the authenticated WebSocket. [Library test](jellyfin-media.test.js) |
| DirectPlay and resume | Decode H.264/AAC, stop through the player and read the saved ticks. Resume must negotiate that position and decode past it. The fixture sets the resume range to 1–90% with a 30-second minimum duration. [Playback test](jellyfin-playback.test.js) |
| Remote control | Pair the controller's cast, pause, resume and stop actions with the receiver's ordered WebSocket commands, decoded video, media URL, item/source IDs and persisted state. [Remote-control test](jellyfin-remote-control.test.js) |
| Universal audio | Check the universal GET for the mono FLAC, HTTP 200/206, `audio/flac` and an advancing audio clock. [Audio test](jellyfin-universal-audio.test.js) |
| Live TV | Open the M3U tuner channel from Guide. Check original stream bytes, decoded video, session reports and release on stop. Reopen as the same user and check channel rows and play count. [Live TV test](jellyfin-live-tv.test.js) |
| Instance archive | As administrator, choose database and subtitles in the backup dialog. Check the create response options, successful list request and the archive path in the visible list. [Backup test](jellyfin-backup.test.js) |
| Emby authentication and settings | Use the connection wizard at `/emby` with touch enabled and legacy authorization disabled. Check discovery, authenticated Info/WS, PG device identity and capabilities, reload and the saved preference. The fixture user has Live TV disabled. [Emby test](emby-auth-info.test.js) |

The media fixture imports the stopped SQLite input into a private PG schema and scans the local library over HTTP. It repeats the frozen H.264/AAC tracks to at least 90 seconds, verifies packet payloads, order and timing against a shared video origin and hashes each container. A separate read-only namespace serves ancestor `.ignore` lookups. [Media fixture](web-fixture.js)

Match reports to the client and media hashes. Emby capture also records the manifest, service worker, startup modules and served resources, including external Cast scripts. After a restart, correlate the UI, HTTP, WebSocket and PG observations with offline diagnostics. Reports redact credentials. Grant notifications only to the client origin when requested by the fixture.
