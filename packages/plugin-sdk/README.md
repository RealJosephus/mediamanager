# Node plugin SDK

[Live TV extensions](live-tv/README.md) · [Lyrics providers](lyrics/README.md) · [Subtitle providers](subtitles/README.md) · [Storage adapters](storage/README.md)

From the repository root, run `npm ci` and `npm pack --workspace @mediamanager/plugin-sdk` to build an installable SDK archive. Install that archive in a separate Node.js project to use the same subpaths and TypeScript declarations as a hosted plugin. The archive includes the matching server runtime.

The bundled `@mediamanager/server-runtime` contains the server sources and the JPEG and HarfBuzz source archives. To inspect the SDK's TypeScript sources and codec build inputs, unpack `build-sources.tar.gz` at a project root and copy the bundled runtime to `src/`. The recipes are under `tools/` and the archive decoder's pinned upstream sources and patches are under `tests/storage/fixtures/archive-codec-current/`.

## Publish a plugin

Set `mediamanager.entry` in the package's top-level `package.json`. The entry module exports `activate(context)`.

`context` provides the plugin's `id`, `dataPath`, `cachePath`, `stateStore` (an atomic plugin-scoped key-value store), `getConfiguration()`, `own(dispose)`, `run(operation)`, `register(kind, extension)`, `logger`, and `onReady(capabilities => ...)` for subscribing to narrowed host domain capabilities (`liveTv`, `fileSystem`, `metadataFiles`, `library`, `users`, `userData`, `mediaSegments`, `mediaAnalysis`, `configuration`, `serverVersion`) once the host finishes startup. Plugins must not access internal server storage or database connections directly.

```json
{
  "name": "@example/example",
  "version": "1.2.3",
  "type": "module",
  "mediamanager": { "id": "example", "name": "Example", "entry": "index.js" }
}
```

Use three numeric components for versions published in a repository, as in `1.2.3`. The host provides the `@mediamanager/plugin-sdk` subpaths. It also provides `fast-xml-parser` when you list it in `dependencies`. Bundle other dependencies with your code. To supply an icon, set `mediamanager.imagePath` to a PNG, JPEG, GIF, WebP or AVIF file in the package.

- **Local repositories** use an absolute file URL on the server, such as `file:///D:/plugins/` or `file:///srv/plugins/`. Place each plugin package in its own subdirectory. Publish repositories on other hosts over HTTP or HTTPS.
- **HTTP and HTTPS repositories** serve a public JSON array and ZIP archives from the same origin. Set `checksum` to the ZIP file's 64-character hexadecimal SHA-256 digest. In PowerShell, use `(Get-FileHash ./example.zip -Algorithm SHA256).Hash`.

```json
[{
  "name": "Example",
  "mediamanager": { "id": "example" },
  "versions": [{ "version": "1.2.3", "sourceUrl": "./example.zip", "checksum": "<archive-sha256>" }]
}]
```

Place `package.json` at the root of the ZIP and omit the `scripts` field. Include only regular files and directories. Exclude `node_modules`, hidden entries and links. ZIP entries may be stored uncompressed or compressed with Deflate. The archive can contain up to 4,096 entries. The ZIP file and its total uncompressed contents are each limited to 32 MiB.

The catalog identifies Node packages by `mediamanager.id` and skips entries that contain only Jellyfin .NET metadata. The installer checks that the package ID and version match the repository entry. To specify a minimum server version, set `targetAbi` (for example, `13.0.0.0`) in the repository's version object and in the package's `mediamanager` object.

## Manage repositories and plugins

| Task | Administrator API |
| --- | --- |
| Configure repositories | Read the list with `GET /Repositories`. Send the complete array of `Name`, `Url` and `Enabled` entries to `POST /Repositories` to save it in `system.xml`. Set `Enabled` to `false` to hide a repository's packages. The built-in repository URL is `mediamanager://plugins/bundled`. |
| Install a plugin | Find compatible versions with `GET /Packages` or `GET /Packages/{name}`. Install with `POST /Packages/Installed/{name}`. Use `assemblyGuid`, `version` or `repositoryUrl` to select a release. Cancel an installation by GUID with `DELETE /Packages/Installing/{packageId}`. |
| List installed plugins | By default, `GET /Plugins` returns the Jellyfin list with each plugin's GUID `Id` and `Version`. MediaManager clients default to an extended list with slugs, configuration and uninstall records. Use `?includeUninstalled=true` to request the extended list or `?includeUninstalled=false` to request the Jellyfin list. |
| Enable, disable or uninstall a plugin | Use the plugin's GUID and version with `POST /Plugins/{pluginId}/{version}/Enable`, `POST /Plugins/{pluginId}/{version}/Disable` or `DELETE /Plugins/{pluginId}/{version}`. |

You can also manage packages from local directories by slug. Run `npm run plugins -- list` to see the extended list. [Plugin CLI](../../tools/plugins.ts)
