# Updating codec source inputs

Use [Codec upstream replay](../.github/workflows/codec-upstream.yml) with the default `locked` option to compare the production sources. For a candidate, choose one component and give the revision below. A comparison runs in a clean directory, reads source files without executing the candidate and exports the affected files and patch results for review. The log shows sizes and SHA-256 digests.

| Component | Candidate input | Source and update procedure |
| --- | --- | --- |
| libarchive, zlib, xz, bzip2 | Numeric release and release archive SHA-256 | [Production input lock](archive-codec-sources.json) and [full build recipe](README-archive-codec.md). Update release URLs, sizes, digests and member paths. Replay the RAR and zlib patches, review any upstream integration, then renew the complete source offer, notices and linker receipt with the runtime. |
| hbjs | Full harfbuzzjs Git commit | [Source offer](../src/images/system-fonts/harfbuzz/source-offer.json) and [build recipe](ci/build-harfbuzz.py). The replay checks the original and modified Makefiles, including the single compiler flag change. Pin hbjs, HarfBuzz, SDK and npm inputs together, then use [Build HarfBuzz](../.github/workflows/build-harfbuzz.yml) and verify text shaping. |
| skia | Full commit from the designated Skia repository | [Source offer](../src/images/jpeg-codec/source-offer.json) and [build recipe](images/build-jpeg-codec.py). Review the reference files, license, DEPS and skcms revision. Refresh libjpeg-turbo and skcms together and use [Build JPEG](../.github/workflows/build-jpeg-codec.yml) before promoting the runtime. |

The retained [archive evidence](../tests/storage/fixtures/archive-codec-current/README.md) includes an earlier RAR5 patch and build. The current patch, complete C file and compiled inputs are bound by the production lock. Preserve the historical files when introducing new build evidence.

For an offline archive replay, run `python tools/ci/codec-upstream.py --component libarchive`. To inspect new reference sources, run `python tools/ci/codec-upstream.py --component skia --revision COMMIT --export NEW_DIRECTORY`. Generated comparison files are separate from accepted runtime assets and frozen compatibility fixtures.
