# Runtime ignore input scope

`native.json` is a byte-for-byte copy of
`tests/library/fixtures/global-scan/native.json` (SHA-256
`d0aac0296699b50bb85ae82d4cb9016ba432337c5e652358a4fcd7d527ab0c1a`).
The runtime integration consumes the recorded retrieval-failure and cancellation
outcomes. It does not rebuild the historical oracle or read its external files.

The original native output, provenance, and historical source/build seal remain
in `../global-scan/`. That provenance has SHA-256
`a9c412ced334b6f62af4a1fbbe1bc8b429c1de389c7f2441d05fb647f08be9f7`
and identifies the original raw recording SHA-256
`079acd441188f2ab3be05f00f0b488afd8b8787a475dd492b5d71cb503162947`.
This copy is not a new native execution or a replacement for that seal.
