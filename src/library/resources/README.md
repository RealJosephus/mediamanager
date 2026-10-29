# Library localization and SortName text resources

`user-view-labels.json` contains the 12 Movie/TV/folder menu labels selected from
105 frozen Jellyfin core cultures. Lookup uses the server's `UICulture`, native
resource-name/BCP-47 mapping, case-insensitive keys and the English fallback.
This is separate from per-request media-stream localization.

Regenerate with `node tests/library/extract-user-view-resources.ts <source-root>`.
`user-view-labels-provenance.json` records the GPL-2.0-only license and SHA-256
digests of all 105 input dictionaries and five behavior sources. Tests verify
each selected value and digest.

## SortName Unicode data

`sort-name-data.json` contains selected readable Unicode 10 / ICU 60 rules for
generating sort names.

The Devanagari and Tamil transforms use the InterIndic rules. Thai uses the
pinned ICU dictionary before logical vowel reordering. Bopomofo preserves
native numeric tones. The remaining Indic scripts use the JavaScript
`transliteration` package. The frozen whole-title corpus and the native phonetic
cases are checked by the library tests.

The default SortName preprocessing, ASCII gate, UTF-16 numeric chunks and Person
special case are implemented in `dto.ts` and `sort-name-filter.ts`. Sort key tests
cover symbols and the spacing produced by transliteration. Display names
and identity inputs keep their original values.

Regenerate for review with `node tools/compat/generate-sort-name-data.mts`.
The tool checks every input against the SHA-256 digests in
`sort-name-sources.json`, and prints the proposed text files as JSON to stdout.
When updating an input, review its digest, regenerate the data and compare the
result against the recorded sort keys.

Unicode's license is in `sort-name-unicode-license.txt`. The source ledger also
identifies the text rules used by the handwritten context algorithms.
