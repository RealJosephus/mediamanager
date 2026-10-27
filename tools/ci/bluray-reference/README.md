# Blu-ray reference

## Verify an original disc

Run the acquisition workflow on Linux to download, verify and extract a complete original disc. The job retains source observations, tool identities, inventories and reader logs in the evidence artifact. [Workflow](../../../.github/workflows/bluray-reference.yml) · [Acquisition](acquire.ts)

```sh
gh workflow run bluray-reference.yml --ref main -f source=sintel
```

| Source | Verification |
| --- | --- |
| `sintel` (default) | Check the official ISO's size, adjacent publisher MD5 and frozen SHA-256 against an independent disk read. Use the actual `7zz` and `bd_info` binaries to verify UDF members, extract every file and detect the disc. Compare the extracted tree with the complete file inventory. [Descriptor and attribution](sintel.json) · [Complete file inventory](sintel-files.json) |
| `avchdcoder` | Acquire Twan Wintjes's original ISO and MDS with `aria2c`. Verify the torrent info hash and all 657 pieces in file order before the same reader checks. This source depends on the tracker and available peers. Its descriptor records the movie grants and the separate author material. [Descriptor and attribution](source.json) |

When a publisher returns HTTP 403 for an informational page, the acquisition receipt records the refusal and the digest of the archived page from that same URL. It still fetches the publisher checksum and verifies the entire ISO and its extracted files.

Sintel is © Blender Foundation, released under CC BY 3.0. Preserve the entire credits scroll when showing or distributing the movie. Logos and unrelated trademarks are excluded from the grant. [Producer terms](https://durian.blender.org/sharing/) · [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)

## Use Sintel in a consumer test

Dispatch the cross-platform workflow to provision the ISO and its extracted tree in the job that runs the test. Enable both native inputs alongside `bluray_reference`. The component and library tests exercise different parts of the pipeline. [Native component](../../../tests/library/real-bluray-components.test.ts) · [Library and database exchange](../../../tests/library/fixtures/real-bluray-current/FULL-CONSUMER.md)

```sh
gh workflow run ci.yml --ref main -f native_reference=true -f native_instance=true -f bluray_reference=true -f test_files=tests/library/real-bluray-native.test.ts
```

Each runner uses its installed 7-Zip reader. On Windows bind the actual `7z.exe` and adjacent `7z.dll` in Program Files. The job retains the 1,593,180,160-byte ISO and every extracted member, including 14 BDMV files and both M2TS streams. `MEDIAMANAGER_TEST_BLURAY_REFERENCE` points to `evidence/receipt.json`. The verifier checks the checkout, run, attempt, producer, reader and complete media before and after the test. Download the small evidence artifact to diagnose a failure. A later job must provision the media again. [Provisioning](provision.ts) · [Input verification](../../validation/bluray-reference-inputs.ts)
