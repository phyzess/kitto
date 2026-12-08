---
name: hindsight
description: Agent-curated private memory — retain and recall project and global insights across sessions. Load at session start and after resolving non-trivial issues.
---

# Hindsight — Private Memory Vault

Curated memory stored in the host-agnostic Private Memory Vault (`--vault`, `$KITTO_VAULT_DIR`, `$KITTO_HOME/state.json` `memory.dir`, or `$KITTO_HOME/vault`):

- L1 insights: `<vault>/projects/<project-key>/insights.jsonl` & `<vault>/global/insights.jsonl`
- L2 active handoffs: `<vault>/projects/<project-key>/handoffs/<ticket-or-branch>.md` (via `context-budget/scripts/handoff.ts --vault`)
- L3 private docs: `<vault>/{global,projects/<project-key>}/{adrs,notes}/`

`<project-key>` is derived from `git --git-common-dir` + normalized remote URL (or `local-`/`dir-` hash), so clones and worktrees share one key. Run `hindsight.ts --help` for full flags.

## Recall & Search

At session start (default `--scope all` merges `global` + `project`, emits active L2 handoff index and zero-network vault staleness warning on `stderr`):

```bash
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts recall --limit 20
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts search '<keyword>' [--include-docs] --limit 10
```

Pass `--check-remote` on `recall` for a bounded read-only `git fetch` staleness check. Use `--include-docs` on `search` to scan L2/L3 Markdown on demand (never bulk-loaded at startup).

## Retain & Lifecycle

Retain non-obvious discoveries, project conventions, or confusing fixes; never retain obvious facts or secrets.

```bash
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts add \
  --context '<brief context>' --insight '<the insight>' \
  [--tags 'a,b'] [--files 'path/file.ts'] [--scope project|global] [--supersedes <id>]
```

- **Promote (`project` → `global`)**: `hindsight.ts promote <id>` (copies to global + appends project tombstone).
- **Archive**: `hindsight.ts archive <id> [--scope project|global] [--promoted-to <ref>]` (append-only tombstone).
- **Redact (secret recovery only)**: `hindsight.ts redact <id> [--reason <text>] [--scope project|global]` (atomically scrubs content fields in place to `[REDACTED]`).
- **Private → Public boundary**: never auto-sync vault entries into public repos; distill via reviewed PRs, then `archive <id> --promoted-to <ref>`.

## Reflect

After significant work, ask: what was non-obvious, what would have saved time, and which 1–2 insights are worth retaining?
