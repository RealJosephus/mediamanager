# Big Buck Bunny DVD reference

Use the acquisition workflow to verify a complete original ISO on a fresh runner. Choose `variant=ntsc` or `pal` and `platform=linux`, `windows`, `macos` or `all`. The source descriptor pins each Archive object, size, SHA-1 and MD5. It also records the NTSC SHA-256 and the digest of its complete VIDEO_TS inventory. [Workflow](../../../.github/workflows/disc-reference.yml) · [Source descriptor](source.json)

```sh
gh workflow run disc-reference.yml --ref main -f variant=ntsc -f platform=linux
```

The downloader checks each HTTPS byte range and its validator, then rereads the complete ISO from disk. The runner's libarchive tar must produce matching simple and detailed member listings. After extraction, every VIDEO_TS entry must match its original name, type and size. Each file is hashed. Once verification succeeds, the runner releases the temporary ISO and retains the complete VIDEO_TS. For NTSC this is 60 entries and 3,190,976,512 file bytes. [Acquisition](acquire.js)

To test probing, scanning and database exchange, dispatch the cross-platform workflow with the complete NTSC input in the **same job**. Each new job acquires its own media. The uploaded evidence includes source metadata, download observations, archive logs, the inventory and receipt. On failure, inspect the phase and errors in `acquisition.json`. [Input verification](../../validation/dvd-reference-inputs.js) · [Consumer scenarios](../../../tests/library/fixtures/real-dvd-current/README.md)

```sh
gh workflow run ci.yml --ref main -f native_reference=true -f native_instance=true -f dvd_reference=true -f test_files=tests/library/real-dvd-native.test.js
```

Big Buck Bunny DVD data is © 2008 Blender Foundation, www.bigbuckbunny.org, under CC BY 3.0. Preserve the movie credits. The grant excludes the cover art, disc print and trademarks. [Producer terms](https://peach.blender.org/about/) · [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)
