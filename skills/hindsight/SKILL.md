---
name: hindsight
description: Agent-curated private memory — retain and recall project and global insights across sessions. Load at session start and after resolving non-trivial issues.
---

# Hindsight — Private Memory Vault

Hindsight stores curated memory in the host-agnostic Private Memory Vault (resolved in order: `--vault <dir>`, `$KITTO_VAULT_DIR`, `memory.dir` in `$KITTO_HOME/state.json`, or `$KITTO_HOME/vault`, defaulting to `~/.local/share/kitto/vault`):

- L1 insights: `<vault>/projects/<project-key>/insights.jsonl` and `<vault>/global/insights.jsonl`
- L2 active handoffs: `<vault>/projects/<project-key>/handoffs/<ticket-or-branch>.md` (written via `context-budget/scripts/handoff.ts --vault`)
- L3 private docs: `<vault>/global/{adrs,notes}/` and `<vault>/projects/<project-key>/{adrs,notes}/`

`<project-key>` is derived from `git rev-parse --git-common-dir` and the normalized remote URL (`<slug>-<sha256_8>`), falling back to `local-<name>-<sha256_12>` for remote-less Git repos or `dir-<name>-<sha256_12>` for non-Git directories, so linked worktrees and separate clones share one key. Inspect it with `project-key [--dir <repo>] [--json]`.

Each L1 v2 record is one JSON line:

```json
{"id":"...","timestamp":"2026-12-01T00:00:00.000Z","host":"pi","scope":"project","context":"refactoring auth module","insight":"JWT validation happens in middleware/auth.ts:42","tags":["auth","jwt"],"file_paths":["src/middleware/auth.ts"]}
```

## When to RECALL and SEARCH

At session start, and whenever memory may be relevant, load the latest 20 active entries (`global` + current `project` merged via default `--scope all`):

```bash
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts recall --limit 20
```

When `--scope` is `project` or `all`, `recall` also prints a compact index of active L2 handoff filenames and first `#` headings on `stderr` without injecting full handoff bodies into `stdout`. Read a listed handoff file only when continuing that task.

For remote-backed Git vaults, `recall` emits a zero-network staleness warning on `stderr` when `FETCH_HEAD` is missing or older than 24 hours (configurable via `KITTO_VAULT_STALE_HOURS`), or when the cached remote ref is already ahead. Pass `--check-remote` (`recall` only) to perform one bounded read-only `git fetch` and report `behind > 0`.

Search active L1 entries across `context`, `insight`, `tags`, and `file_paths`:

```bash
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts search '<keyword>' --limit 10
```

To search L3 private ADRs, notes, and L2 handoffs on demand alongside L1 insights (never bulk-loaded at startup), pass `--include-docs`:

```bash
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts search '<keyword>' --include-docs --limit 10
```

Options: `--scope project|global|all` (default `all`), `--include-archived` (include archived or superseded entries), `--include-docs` (`search` only), `--check-remote` (`recall` only), `--dir <repo>`, `--vault <dir>`, and `--json`. Missing files return empty results; malformed lines are skipped with a stderr warning.

## When to RETAIN

Write a memory when you discover something that took non-trivial effort, will save a future agent significant time, records a project-specific convention, or explains a confusing fix. Do not retain obvious facts, trivial tasks, or secrets/credentials.

```bash
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts add \
  --context '<brief context>' \
  --insight '<the insight>' \
  --tags 'tag1,tag2' \
  --files 'path/to/file.ts' \
  --scope project
```

- `--scope` defaults to `project`; pass `--scope global` for cross-project conventions or habits.
- Pass `--host pi|codex|dsh|agy|unknown` when known, and `--supersedes <id>` to replace an outdated active entry without rewriting JSONL history.
- `--tags` and `--files` are comma-separated (empty items ignored). Pass `--json` for machine-readable output.

## Lifecycle: `promote`, `archive`, `redact`, and `migrate`

- **Promote (`project` → `global`)**: copy an active project entry into `global/insights.jsonl` with a new `id` and append an archive tombstone (`promoted_to: "global:<new-id>"`) to the project file:

  ```bash
  ~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts promote <id> [--dir <repo>] [--json]
  ```

- **Archive**: append a tombstone record without rewriting history (`--scope` defaults to `project`; pass `--promoted-to <ref>` after manual PR declassification):

  ```bash
  ~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts archive <id> [--scope project|global] [--promoted-to <ref>] [--dir <repo>] [--json]
  ```

- **Redact (secret recovery only)**: when a literal secret was accidentally stored and blocks `kitto memory sync --apply`, atomically scrub matching record(s) for `<id>` in place (replacing content fields with `[REDACTED]`, marking `archived: true` and `redacted: true`, resolving symlinked stores, and preserving file permissions). Use `archive` for normal retirement; reserve `redact` for secret removal:

  ```bash
  ~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts redact <id> [--reason <text>] [--scope project|global] [--dir <repo>] [--json]
  ```

- **Legacy migration**: if `<project_root>/.pi/hindsight.jsonl` exists, `recall` warns on `stderr`. Import entries idempotently without deleting the legacy file:

  ```bash
  ~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts migrate [--dir <repo>] [--json]
  ```

  Review the imported entries, then remove `<project_root>/.pi/hindsight.jsonl` manually when ready.

- **Private → Public boundary**: never sync vault entries automatically into public repositories (`AGENTS.md`, `config/instructions/common.md`, or repo ADRs); distill via reviewed PRs, then run `archive <id> --promoted-to <ref>`.

## When to REFLECT

After significant work, ask:

1. What did I learn that was not obvious?
2. What would have made this task faster to understand?
3. Which one or two insights should be retained?
