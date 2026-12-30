# Project Goals

### G1 — Bounded Cache Latency (Priority: P0)
- **Metric:** p95 cache `set` + `get` latency at 1,000 entries.
- **Baseline → Target:** 18 ms → <= 25 ms.
- **Guardrail:** Peak heap stays <= 64 MB and core runtime keeps zero external npm dependencies (`P2`).
- **Verify:** `node src/cache.mjs --bench`

### G2 — Strict Config Integrity (Priority: P0)
- **Metric:** Rejection rate on malformed or schema-invalid config manifests.
- **Baseline → Target:** 100% rejection (0 silent fallbacks).
- **Guardrail:** Every validation error names the offending config field (`P1`).
- **Verify:** `node src/config-loader.mjs --check`
