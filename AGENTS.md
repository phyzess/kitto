# Contributor and agent rules for Kitto

These rules apply to developing this repository. Never put repo-development rules in `config/instructions/common.md` or `config/<host>/AGENTS.md`.

- **Scope (R9):** One concern per PR; do not clean up unrelated code or comments.
- **Single plan (R1):** Build preview and apply from one plan object; assert in tests that preview output equals what apply executes.
- **Paths & config (R2/R3):** Compare filesystem locations with `sameLocation` from `lib/paths.ts` (test with symlinked `TMPDIR`). Parse TOML/YAML with structured parsers, never regex.
- **Threat model:** Every defensive branch must map to an in-scope threat in [ADR 007](docs/adr/007-threat-model.md). Do not guard excluded threats.
- **Hosts & versions (R6):** Keep host metadata (package, installer, channel, Node floor) in `lib/hosts/registry.ts` (`HOST_NAMES`, `HOST_SPECS`, `isHostName`). Do not hardcode host CLI version baselines in runtime code; CI-only deterministic install pins live in `scripts/ci-install-native.ts`.
- **Evidence (R4/R5):** Claims about host behavior, billing, or limits require a recorded command and host version.
- **Tests (R7/R8):** Every behavior change needs a test that fails without it. Vitest runs with `isolate: false`: restore `process.env`, `console.*`, and `globalThis.*` in `finally` or `onTestFinished`. Review CI-only tests (`tests/native.test.ts`) when changing behavior or state shape.
- **Verify:** Run `npm run fmt && npm run preflight` and `python3 -m unittest discover -s tests -v`. Update `CHANGELOG.md` (`Unreleased`).
