# ADR 012: Host-agnostic Private Memory Vault

Status: accepted.

## Context

Kitto's `hindsight` skill currently stores project memory at `<project_root>/.pi/hindsight.jsonl` ([skills/hindsight/SKILL.md](../../skills/hindsight/SKILL.md)). That layout creates five structural problems as Kitto expands across hosts and worktrees:

- **Host-coupled storage path.** The `.pi/` directory suggests Pi ownership even though `hindsight` is a shared skill deployed to `~/.agents/skills/` and executed via `~/.agents/bin/kitto-node` ([ADR 009](009-tool-node-and-launcher.md)) across Pi, Codex, DeepSeek Harness (DSH), and Antigravity (`agy`).
- **Checkout-local and ephemeral.** Keeping `.pi/hindsight.jsonl` inside the working repository ties memory to one checkout (and `.pi/` is gitignored to keep personal notes out of project commits). Linked worktrees created by `kitto worktree` do not share `.pi/hindsight.jsonl`, and insights do not follow the owner across machines.
- **No global tier or context budget.** There is no cross-project store, and no split between compact L1 insights, active L2 session handoffs, and deeper L3 ADRs or notes, risking prompt bloat against the 200K ceiling ([ADR 005](005-dsh-compaction-budget.md), `skills/context-budget/SKILL.md`).
- **Incompatible with `state.source`.** Kitto's configuration checkout (`state.source`) holds portable, low-frequency, potentially public rules, skills, and MCP declarations with fast-forward-only `kitto update` semantics ([ADR 003](003-runtime-and-worktree-safety.md)). High-frequency private memory commits would block fast-forward updates and risk exposing private project details in a public configuration repository.
- **Threat-model traceability.** [ADR 007](007-threat-model.md) requires every new defensive branch, validation, or lock to name the in-scope threat it addresses.

## Decision

1. **Dual-repository separation and vault resolution.** Separate portable configuration from personal memory across two independent repositories:
   - **Config Repo (`state.source`).** Continues to hold portable, low-frequency, potentially public configuration (`config/instructions/common.md`, `config/<host>/AGENTS.md`), skills, and MCP templates ([ADR 001](001-configuration-and-host-boundaries.md), [ADR 002](002-mcp-portability-and-ownership.md)). `kitto update` keeps its clean fast-forward-only semantics.
   - **Private Memory Vault (`memoryRepo`).** A dedicated **private** Git repository (configured under `state.json` `memory`, e.g. `memory.dir` and `memory.repo`), checked out by default at `$KITTO_HOME/vault` (`~/.local/share/kitto/vault` when `KITTO_HOME` and `XDG_DATA_HOME` follow `lib/kitto-home.ts`).
   - **Directory resolution order.** Resolve the vault directory in order: `$KITTO_VAULT_DIR` > `state.json` `memory.dir` > `$KITTO_HOME/vault`.
   - **Offline local-only operation.** When no Git remote is configured (`memory.repo` absent and no vault Git remote), the vault operates offline as a plain local directory; local read/write operations never require network access or a remote.

2. **Host-agnostic 3-tier layout and context budget discipline.** Pi, Codex, DSH, and Antigravity (`agy`) share the vault through Kitto's shared runtime surface (`~/.agents/bin/kitto-node` and `~/.agents/skills/`). Deployed skill scripts stay self-contained without cross-boundary runtime imports from `lib/`. Inside the vault root, memory is organized into three tiers across global and project scopes:

   ```text
   <vault>/
     global/
       insights.jsonl                     # L1: cross-project curated insights
       adrs/                              # L3: private cross-project ADRs
       notes/                             # L3: private cross-project notes
     projects/<project-key>/
       insights.jsonl                     # L1: replaces <project_root>/.pi/hindsight.jsonl
       handoffs/<branch-or-ticket>.md     # L2: active task/session handoffs
       adrs/                              # L3: private project ADRs
       notes/                             # L3: private project notes
   ```

   - **Session startup budget.** Startup recall reads only recent active L1 entries (`global` + current `project`) and active L2 handoff headings/filenames (an index, not full handoff bodies). L3 documents (`adrs/`, `notes/`) are **never** bulk-injected at startup and are searched only on demand (e.g., `search --include-docs`).

3. **Cross-machine and worktree-stable `project-key`.** Compute `<project-key>` deterministically so linked worktrees and separate clones on different machines resolve to the same directory:
   - **Worktree unification.** Probe Git via `git rev-parse --git-common-dir` (with inherited `GIT_*` overrides cleared, as in `lib/worktree-audit.ts`) so all linked worktrees of a repository share one common Git identity and canonical repository root.
   - **Remote-backed Git repositories.** Prefer `remote.origin.url`, falling back to the first configured remote if `origin` is absent. Normalize the URL by stripping `ssh://`, `https://`, and `http://` schemes, stripping userinfo credentials (`user:pass@` or `user@`), converting SCP syntax (`git@host:owner/repo`) to `host/owner/repo`, lowercasing the host segment, and stripping trailing `/` and `.git`. Produce `<sanitized-slug>-<sha256(normalized).slice(0, 8)>`.
   - **Local Git repositories without remotes.** Produce `local-<sanitized-basename>-<sha256(realpath(repoRoot)).slice(0, 12)>`.
   - **Non-Git directories.** Produce `dir-<sanitized-basename>-<sha256(realpath(dir)).slice(0, 12)>`.
   - **Path identity invariant.** All filesystem location comparisons (ancestor containment checks, `state.source` separation, directory traversal bounds) use `sameLocation` from `lib/paths.ts` (or equivalent canonicalization inside self-contained skill scripts), never raw string `===` on `resolve()` or `realpathSync()`.

4. **L1 JSONL v2 schema (backward-compatible with v1).** Preserve every v1 field (`timestamp`, `context`, `insight`, `tags`, `file_paths`) and add optional v2 fields:
   - `id` (`string`): unique stable identifier for the entry.
   - `host` (`'pi' | 'codex' | 'dsh' | 'agy' | 'unknown'`): originating host.
   - `scope` (`'project' | 'global'`): entry scope.
   - `supersedes` (`string`): `id` of an earlier entry replaced by this entry.
   - `archived` (`boolean`): marks the entry inactive in default recall/search.
   - `promoted_to` (`string`): destination reference when promoted or declassified.
   - **Append-only mutation semantics.** Normal writes never rewrite JSONL history in place. `archive <id>` appends a tombstone/archive record referencing the target `id` (with `archived: true`, `timestamp`, and optional `promoted_to`), so concurrent appends do not conflict. Readers assign legacy v1 lines lacking `id` a deterministic content hash, fold records per `id` in `timestamp` order to resolve latest state (preserving base metadata under tombstones for explicit archived inspection), and exclude archived or superseded entries from default active `recall` and `search`.

5. **Promotion vs. declassification boundary.**
   - **`project → global` (same privacy boundary).** `promote <id>` copies a project-level L1 insight into `global/insights.jsonl` with `scope: 'global'` inside the private vault and may append an archive tombstone on the project entry referencing `promoted_to: "global:<new-id>"`.
   - **`private → public` (declassification boundary).** Moving knowledge from the private vault into public or shared configuration (`AGENTS.md`, repository ADRs, or `config/instructions/common.md`) is explicitly **not** an automated sync layer. It happens only through a manual or agent-assisted distillation PR reviewed and approved by the owner; once landed, the private entry may be archived with `promoted_to` pointing to the public target reference.

6. **Pure Git sync (`kitto memory init / status / sync [--apply]`) and legacy migration.**
   - **Command surface.**
     - `kitto memory init`: validate and initialize the vault directory, optionally wire a private Git remote (`memory.repo`), and record `memory` settings in `$KITTO_HOME/state.json`.
     - `kitto memory status`: read-only report of resolved vault path, Git remote configuration, pending local changes, divergence, active `project-key`, and any legacy `<project_root>/.pi/hindsight.jsonl` files.
     - `kitto memory sync [--apply]`: preview (default) and apply share one plan object; preview performs no writes or remote mutations, and `--apply` executes the exact planned actions under a `lib/locks.ts` write lock (`locked`).
   - **Sync protocol.** Before committing or pushing, scan all pending/staged vault changes with `literalSecretsIn` from `lib/mcp-credentials.ts` and block on any match. Commit local vault edits, fetch from the configured private remote if present, resolve any diverged or conflicting files deterministically, commit the merge result if needed, and push:
     - **`*.jsonl` deterministic merge.** Union valid lines from both sides, deduplicate and fold records sharing the same `id` (falling back to deterministic content hash for v1 lines without `id`) in `timestamp` order so tombstone updates (`archived: true`, `promoted_to`) overlay base fields without losing original metadata, and sort deterministically by `timestamp` (with `id` tie-breaker).
     - **`*.md` conflict preservation.** Never silently overwrite or drop either side of a conflicting Markdown file (`handoffs/`, `adrs/`, `notes/`); keep the local file intact, write the conflicting remote version as `<name>.conflict-<host>-<ts>.md`, and report all conflict artifacts for manual resolution.
   - **Legacy migration.** `hindsight.ts migrate` merges `<project_root>/.pi/hindsight.jsonl` into `projects/<project-key>/insights.jsonl` idempotently (deduplicating via `id` / content hash) without deleting the user's original `.pi/hindsight.jsonl`. `hindsight.ts recall` emits a warning on `stderr` whenever a legacy `.pi/hindsight.jsonl` file is present.

## ADR 007 threat model mapping

| Guard | ADR 007 in-scope threat |
| --- | --- |
| Refuse `memory.dir` equal to, inside, or enclosing `state.source` (checked via `sameLocation`) and refuse `memory.repo` matching `state.source`'s normalized remote; keep `private → public` strictly manual | Loss of user-owned configuration & credential/data leakage into synced public repositories |
| Scan pending/staged vault changes with `literalSecretsIn` (`lib/mcp-credentials.ts`) before commit or push; abort on match with file path and label only | Credential leakage into synced repositories |
| Guard mutating vault operations (`init`, `sync --apply`) with `lib/locks.ts` (`owner.json` liveness check and `--break-lock` per [ADR 006](006-main-sync-decisions.md)); use append-only L1 JSONL writes | Concurrent Kitto runs — two runs or an interrupted run must not interleave or corrupt writes |
| Build `kitto memory sync` preview and apply from one plan object; merge `*.jsonl` deterministically via union-dedup by `id` (fallback content hash) sorted by `timestamp`; preserve both versions of `*.md` conflicts as `<name>.conflict-<host>-<ts>.md` and report them; migrate `.pi/hindsight.jsonl` without deleting it | Loss of user-owned configuration & worktree/runtime mistakes by the owner or their agents |
| Resolve Git common directory via `git rev-parse --git-common-dir` (stripping `GIT_*` overrides), compare locations via `sameLocation`, bound network Git calls, and work offline without a remote | Environmental variance — symlinked `TMPDIR`, linked worktrees, and offline or slow remotes |

No guard here maps to an out-of-scope threat in [ADR 007](007-threat-model.md). Kitto still does not defend against a malicious local user, a compromised Git remote or account, or an adversary writing into `$KITTO_HOME` or vault files deliberately; extending that boundary requires amending ADR 007.

## Out of scope

- Automated promotion or synchronization from the private vault into public repositories (`AGENTS.md`, `config/instructions/common.md`, or repository ADRs).
- Semantic vector indexing, embedding pipelines, LLM-driven background summarization, or daemon file watchers.
- Implicit `git pull` or `git push` on every `hindsight.ts add` or `recall` invocation; remote synchronization is explicit via `kitto memory sync --apply`.
- Altering host-native internal session/memory databases (Pi extension stores, DSH session logs, or Codex internal state).
- Security boundaries against malicious local OS users or compromised Git remotes ([ADR 007](007-threat-model.md)).

## Consequences

- Pi, Codex, DSH, and Antigravity (`agy`) share one portable, worktree-stable private memory space across machines without committing `.pi/` directories into project repositories or polluting `state.source`.
- `kitto update` keeps clean fast-forward semantics on `state.source`, while memory history syncs through `kitto memory sync` with deterministic JSONL merges and non-destructive Markdown conflict preservation.
- Session startup context remains bounded by loading only recent L1 insights and active L2 handoff headings/filenames, keeping L3 documents opt-in via search.
- Existing `<project_root>/.pi/hindsight.jsonl` files remain intact during `hindsight.ts migrate`, and `recall` alerts operators on `stderr` until legacy files are retired manually.
- Implemented across `lib/memory-sync.ts`, `bin/kitto.ts` (`kitto memory init / status / sync`), `skills/hindsight/scripts/hindsight.ts` (`project-key`, `archive`, `promote`, `migrate`, `--include-docs`, active L2 handoff index), `skills/context-budget/scripts/handoff.ts` (`--vault`), and the rule/skill updates verified under `scripts/rule-eval.ts`.
