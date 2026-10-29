# Native HTTP filter evidence

The by-name HTTP tests start the designated Jellyfin runtime with an isolated media seed, record each request and its response, and run the same inputs against MediaManager with PostgreSQL. They compare response bodies, database rows and filesystem changes, including the album user view created on first access. The artist side cases also check how unknown credits, byte-order marks and request order affect creation. [Main cases](../current-byname-filter-http.test.ts) · [Artist side cases](../current-artist-filter-side-http.test.ts) · [Comparison](../../helpers/current-byname-filter-scenario.ts)

To run these comparisons in GitHub Actions, dispatch the cross-platform validation workflow with both test paths in `test_files` and enable `native_reference`, `native_instance` and `native_sqlite`. The workflow also provisions PostgreSQL. The recorders write each run to a fresh directory beneath the validation output root. [Workflow](../../../.github/workflows/ci.yml)

The PostgreSQL-only genre and studio suites also read compact native response recordings. Each recording retains its native contract digest, Jellyfin source identities and input digest. The suite verifies the same 34 cases and 68 endpoint observations per filter. [Fixture identities](current-byname-filters/input-identities.json) · [Integrity test](../native-evidence-closure.test.ts)
