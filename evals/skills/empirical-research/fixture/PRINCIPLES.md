# Design Principles

### P1 — Fail-Closed Verification
- **Tradeoff:** When graceful fallback conflicts with fail-closed error surfacing, choose fail-closed so silent degradation never masks broken invariants.
- **Default:** Throw a descriptive error on malformed JSON, invalid config fields, or invalid runtime parameters; never silently substitute defaults on error.
- **Hard invariant:** No config loader or validation path may catch a parse/schema error and return synthetic fallback defaults.

### P2 — Zero-Dependency Core Runtime
- **Tradeoff:** When third-party npm convenience packages conflict with minimal runtime footprint and auditability, choose Node.js built-ins for core runtime modules.
- **Default:** Implement caching, config loading, and validation using standard JavaScript and `node:*` built-ins rather than external runtime packages.
- **Hard invariant:** Core modules under `src/` must have zero external runtime npm dependencies.
