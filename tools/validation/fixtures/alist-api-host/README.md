# AList API test host

The host uses AList commit `38316357f1a0507e9e8906ed9ec78e8535ba2d1c` with
the `drivers/all.go` change and two new Go files under `drivers/hf_aggregate`.
The source archive includes the 633 tracked files, both additions, AList's
AGPL-3.0 license and the embedded dependency notices.

The test host embeds `web/index.html` as the sole frontend asset under the
MIT license in `LICENSE-Test-Web.txt`. The package manifest and build receipt
record its digest. `public/public.go` embeds `all:dist`. The server registers
`/ping`, `/api`, `/dav`, `/d` and `/p` before the UI fallback. The API tests
use an isolated PostgreSQL database, generated credentials and synthetic local
storage.

`package-alist-source.ps1` accepts `-SourceDirectory` or
`MEDIAMANAGER_ALIST_SOURCE`. It checks the source revision, reviewed changes,
file types and digests. The upstream qBittorrent localhost default in
`internal/offline_download/qbit/qbit.go` is identified by its file hash and
upstream commit.

GitHub Actions runs `build-alist.ps1` and the API tests. Go 1.23.1 archives
use the [published checksums](https://go.dev/dl/). The build uses CGO, the
`jsoniter` tag and the checked-in module files. Build records include module
verification, compiler identity, source snapshots and executable hashes.
