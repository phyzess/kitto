# ADR 013: Git-First global CLI and self-updating runtime

Status: accepted.

## Context

Previously, Kitto distributed configuration and skills through Git (`state.source`, defaulting to `~/.local/share/kitto/config`) while distributing Kitto's own code (`bin/`, `lib/`, `integration/`) through npm releases (`@phyzess/kitto`). Every change to Kitto code required cutting an npm release on the authoring machine and running `npm install -g @phyzess/kitto@latest` before `kitto update --apply` on every other machine.

With [ADR 009](009-tool-node-and-launcher.md), Kitto already deploys its own standalone global CLI entries (`~/.local/bin/kitto` and `~/.agents/bin/kitto`) pinned to the recorded tool Node and `$KITTO_HOME/runtime/bin/kitto.mjs`. Global invocation no longer depends on an npm global install.

## Decision

1. **Git is the single source of truth.** Both configuration/skills and Kitto runtime code are synchronized from the tracked Git repository (`state.source`). Routine npm publishing is retired.
2. **One-line bootstrap for new machines.** Root `install.sh` (strict POSIX `sh`) checks `git` and `node >= 26`, clones the repository into `$KITTO_HOME/config` with its `.git/kitto-bootstrap.json` marker, and delegates to `./setup.sh` to build `dist/`, install `$KITTO_HOME/runtime`, and deploy the global `~/.local/bin/kitto` entry.
3. **Incremental source build and two-phase handoff in `kitto update --apply`.**
   - `lib/source-runtime.ts` computes a deterministic hash over runtime-affecting paths (`bin/`, `lib/`, `integration/`, `package.json`, `package-lock.json`, `vite.config.mjs`, `scripts/build-dist.ts`, `scripts/stable-node-imports.ts`). Config-only or skill-only updates leave this hash unchanged and skip the build completely.
   - When `kitto update --apply` runs from `$KITTO_HOME/runtime` against a Kitto source checkout (`name === '@phyzess/kitto'` with `bin/kitto.ts`) and the source hash changed (or `--rebuild` is passed), Kitto runs `npm ci --ignore-scripts` only if build dependencies are missing or `package-lock.json` changed, then runs `npm run build` using the recorded tool Node.
   - After releasing the home lock, Kitto spawns the newly built `dist/bin/kitto.mjs update --apply --skip-pull` with `KITTO_SELF_UPDATE_HANDOFF=1`. Because the child runs from `dist/` rather than `$KITTO_HOME/runtime`, it executes the existing [ADR 003](003-runtime-and-worktree-safety.md) checkpointed `installRuntime()`, deploys with the new code, and records `state.runtimeCommit` and `state.runtimeSourceHash`.
   - User-owned config-only repositories (without Kitto TypeScript sources) keep the existing behavior and do not trigger builds.
4. **Git-first status, versions and update notices.**
   - `kitto status` reports `runtimeCommit` vs source `HEAD` and warns when an unmanaged `kitto` binary on `PATH` (such as a legacy `npm install -g @phyzess/kitto`) shadows Kitto's managed CLI entry.
   - `kitto versions` reports Kitto as `kind: 'git'` with `commit` and `sourceCommit`, querying `git ls-remote` under `--online` instead of the npm registry.
   - `lib/update-notice.ts` checks the tracked Git remote head instead of polling `registry.npmjs.org`.

## Threat-model mapping (ADR 007)

- Source updates remain fast-forward only (`git pull --ff-only`); dirty, detached, upstream-less, or diverged checkouts still fail before writing.
- `npm ci` runs with `--ignore-scripts`; `KITTO_SELF_UPDATE_HANDOFF=1` prevents recursive re-exec loops.
- `runtime.previous` checkpointing and `kitto setup --recover` remain intact if deployment fails after the runtime swap.

## Consequences

- Cross-machine synchronization of both rules/skills and Kitto code requires a single `kitto update --apply`.
- Existing machines that previously installed `@phyzess/kitto` globally via npm should run `npm uninstall -g @phyzess/kitto` once so `~/.local/bin/kitto` is not shadowed.
