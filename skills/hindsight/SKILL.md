---
name: hindsight
description: Agent-curated private memory and local episodic log — retain and recall project and global insights across sessions, plus run on-demand deep recall over verbatim multi-host logs. Load at session start and after resolving non-trivial issues.
---

# Hindsight — Layered Private Memory & Episodic Deep Recall

Kitto separates memory into three logical layers across two physical tiers:

- **Layer B — Curated Private Memory Vault** (cross-machine private Git repo; `--vault`, `$KITTO_VAULT_DIR`, `$KITTO_HOME/state.json` `memory.dir`, or `$KITTO_HOME/vault`):
  - L1 insights: `<vault>/projects/<project-key>/insights.jsonl` & `<vault>/global/insights.jsonl`
  - L2 active handoffs: `<vault>/projects/<project-key>/handoffs/<ticket-or-branch>.md` (via `context-budget/scripts/handoff.ts --vault`)
  - L3 private docs: `<vault>/{global,projects/<project-key>}/{adrs,notes}/`
- **Layer C — Project-Bound Micro-Skills (μS)** (`<vault>/projects/<project-key>/micro-skills.md`, inside the Git Vault, ≤ 12 single-line `- <trigger> → <action>` retrieval rules, ≤ 80 code points each, pure strategy with zero facts or secrets; strictly project-bound and never auto-promoted to `global/micro-skills.md`).
- **Layer A — Local Episodic & Procedural Log** (`$KITTO_EPISODIC_DIR` or `$KITTO_HOME/episodic/`, strictly local and never inside the Git Vault, `0700` dirs / `0600` files):
  - Monthly sharded append-only TSV logs normalized from 5 hosts (`pi`, `claude`, `codex`, `agy`, `dsh`) under `projects/<project-key>/` (or `_unscoped/` when a session has no `cwd`, e.g., `agy` sessions whose `conversation_id` is absent from `<agyHome>/conversation_summaries.db`):
    - `turns-YYYY-MM.tsv`: verbatim bilateral `user` & `assistant` turns (`seq\tYYYY-MM-DD HH:MM\thost:sid8\trole\tcontent`)
    - `episodes-YYYY-MM.tsv`: procedural `cmd|edit|test|error|note` traces with `ok|fail|info` status, 4,096-char head/tail truncation, pre-disk secret redaction, and `[MEM_SEARCH_OMITTED ...]` self-search isolation.
    - `recall-traces.jsonl`: opt-in local Deep Recall self-audit traces (`grounded` / `flawed`, secret-redacted) used to distill project micro-skills.

`<project-key>` is derived from `git --git-common-dir` + normalized remote URL (or `local-`/`dir-` hash), so clones and worktrees share one key across both layers.

## Layer B — Fast Path Recall (Session Start)

Use `--format compact` at session start for a bounded Fast Path (stratified quota ≤ 16 entries: pinned global/project + recent project/global, 400-char entry cap, 10,000-char total cap, explicit omitted counts, active L2 handoff index, and zero-network vault staleness warning on `stderr`):

```bash
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts recall --format compact
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts get <id>
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts search '<keyword>' [--include-docs] --limit 10
```

- Expand any truncated compact entry on demand with `hindsight.ts get <id>`.
- Pass `--check-remote` on `recall` for a bounded read-only `git fetch` staleness check.
- Use `--include-docs` on `search` to scan L2/L3 Markdown on demand (never bulk-loaded at startup).

## Layer B — Retain & Lifecycle

Because Layer A preserves verbatim details and troubleshooting traces locally, keep Layer B focused on evergreen rules, architecture invariants, and cross-machine decisions. Never write secrets (pre-write secret gate rejects plaintext credentials with exit code 2).

```bash
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts add \
  --context '<brief context>' --insight '<the insight>' \
  [--priority pinned|normal] [--session-id <id>] [--log-ref turns-YYYY-MM.tsv#seqN] \
  [--tags 'a,b'] [--files 'path/file.ts'] [--scope project|global] [--supersedes <id>]
```

- **Pin evergreen rules**: `--priority pinned` reserves startup quota slots so critical invariants are never crowded out by recent entries.
- **Attach Layer A provenance**: `--session-id <id> --log-ref <turns-YYYY-MM.tsv#seqN>` links a curated insight back to the verbatim local log without copying raw history into Git.
- **Promote (`project` → `global`)**: `hindsight.ts promote <id>` (copies to global + appends project tombstone).
- **Archive**: `hindsight.ts archive <id> [--scope project|global] [--promoted-to <ref>] [--no-restore-superseded]` (append-only tombstone; `--promoted-to` or `--no-restore-superseded` prevents restoring a superseded predecessor).
- **Redact (secret recovery only)**: `hindsight.ts redact <id> [--reason <text>] [--scope project|global]` (scrubs content fields in place to `[REDACTED]`; rotate keys if already pushed).
- **Private → Public boundary**: never auto-sync vault entries into public repos; distill via reviewed PRs, then `archive <id> --promoted-to <ref>`.

## Layer A — Episodic Log (`mem-log.ts`) & Deep Recall

### Read/Write Decoupling & Durability Notes

- **Write commands (lock-protected)**: `ingest`, `prune`, and `trace-record` acquire `.locks/episodic.lock` under the episodic root. `micro-skills apply` acquires `$KITTO_HOME/locks/hindsight-<vaultHash>.lock` (never inside `<vault>`).
  - **Append-then-index crash window**: `ingest` appends TSV rows before atomically renaming `index.json`. A hard crash between TSV append and index rename can leave uncommitted trailing rows; `ingest --rebuild` resets derived TSVs cleanly from current host logs (note: host logs already rotated away cannot be re-derived, and previously pruned months still present on disk will be re-ingested).
  - **Corrupt / wrong-version `index.json`**: commands exit `1` with an actionable error instead of silently resetting counters and duplicating rows.
  - **Safe `prune` default**: `prune --before <YYYY-MM>` defaults to the current working directory's project (matching `search`/`read`); pass `--all-projects` to prune every project. It deletes only whole monthly shards strictly older than `<YYYY-MM>` without rewriting remaining shards, renumbering logical `seq`, or touching host source logs.
- **Read commands (zero-write, lock-free by default)**: `search`, `read`, `stats`, `date`, `status`, `distill-prompt`, and `micro-skills validate` perform zero writes and take no locks, making them safe for concurrent read-only subagents. When host logs have uningested updates, Layer A query commands print a 1-line `stderr` staleness hint. Pass `--refresh` from a parent session to run incremental `ingest` before querying.
- **`agy` workspace scoping & `_unscoped/`**: `agy` transcripts store workspace paths in `<agyHome>/conversation_summaries.db` (`workspace_uris`), which `ingest` reads read-only. Any session without a resolvable `cwd` lands in `_unscoped/`; pass `--include-unscoped` (or `--all-projects`) on `search`/`stats` to include it alongside the current project.

```bash
# 1. Explicit incremental ingest (parent session, zero-LLM)
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts ingest --incremental

# 2. Compact regex search (newest-first by default, ±120 char snippet + {total_hits, shown, truncated} footer)
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts search 'vault|记忆库|memory-sync' \
  [--file turns|episodes|all] [--role user|assistant] [--since YYYY-MM-DD] [--until YYYY-MM-DD] \
  [--order newest|oldest] [--offset 0] [--limit 30] [--max-chars 16000] [--mode compact|full] \
  [--include-unscoped] [--all-projects]

# 3. Read verbatim context by logical seq (sorted by seq across shards; hard cap 100 entries / 20K chars; [PRUNED_SHARD] if pruned)
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts read \
  --file turns --shard 2026-12 --around-seq 42 --radius 15

# 4. Aggregate counts before reading (native sort | uniq -c replacement)
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts stats 'vitest|lint' --by day|session|role|status [--include-unscoped]

# 5. Deterministic cross-platform UTC date arithmetic
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts date window --ref 2026-12-09 --offset -14d
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts date diff 2026-10-03 2026-12-09

# 6. Inspect indexed coverage or prune old monthly shards (current project by default; pass --all-projects for all)
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts status
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts prune --before 2026-06 [--all-projects]
```

### Deep Recall Triggers

Trigger Deep Recall only when Fast Path is insufficient:

1. The user asks for specific past details, parameters, decisions, or commands previously suggested by the assistant.
2. Multi-hop conflict resolution across sessions ("this setting changed three times — which one is current?").
3. Debugging a recurring error or test failure where past local command/test traces (`episodes-YYYY-MM.tsv`) help.
4. Fast Path reports omitted entries or a Layer B `provenance` `log_ref` needs full surrounding context.

### Guardrails: Call Budget, Bilingual Regex `|`, and Abstention

- **Call budget**: target **6–8 tool calls** (soft budget), **hard cap 12** per Deep Recall task. Check `stats` or compact `search` before `read`; always inspect `{ total_hits, shown, truncated }` and narrow by `--since`/`--until`, `--role`, or `--file` when `truncated: true`.
- **Subagent isolation & model floor**: in hosts with subagents, run `mem-log.ts ingest --incremental` once in the parent session, then delegate read-only `search`/`read`/`stats`/`date` loops to a read-only subagent returning verified conclusions with `<shard>#seq<N>` citations (< 1K tokens) to protect the main context and KV prefix cache. Skip multi-hop Deep Recall on small/lightweight models (≤ 9B / `flash_lite`) — use Layer B Fast Path instead.
- **Bilingual regex alternation (`|`)**: because local histories mix Chinese, English, and code identifiers, combine bilingual synonyms and symbol names in one pattern (e.g. `vault|记忆库|memory-sync`, `timeout|超时|EAGAIN`).
- **Abstention rule**: if 2–3 reformulated queries return `total_hits: 0` in `stats`/`search`, or logs only show an unconfirmed plan/mention rather than confirmed execution, **explicitly abstain** ("no confirmed record found in local logs") — never fabricate past details.

## Layer C — Project-Bound Micro-Skills (μS) & Trace Distillation

Layer C captures concise, project-specific retrieval strategies distilled from real Deep Recall misses without bloating global rules:

- **Strict format (`<vault>/projects/<project-key>/micro-skills.md`)**: Markdown list items `- <trigger> → <action>` (using U+2192 `→`), hard cap **≤ 12 rules**, single-line, **≤ 80 Unicode code points** per rule (excluding `- `), no duplicates, pure retrieval/verification/abstention strategy only (no facts, parameter values, answers, or secrets).
- **Domain isolation**: project micro-skills are strictly bound to `<project-key>` and **never** auto-promoted to `<vault>/global/micro-skills.md` (`micro-skills apply` rejects `--global` and `--promote` with exit code 2).
- **Fast Path integration (read-only)**: `hindsight.ts recall` emits a zero-body `stderr` discovery line when `<vault>/projects/<project-key>/micro-skills.md` exists (load it only when entering Deep Recall), and emits a 1-line reminder when `>= 4` undistilled `flawed` traces accumulate locally.

```bash
# 1. Opt-in: record a Deep Recall trace locally (never auto-written by search/read; secrets redacted; 0600)
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts trace-record \
  --query 'find vault sync merge rule' --verdict flawed --symptom unhandled_truncation \
  --cmd 'mem-log.ts search "vault|sync"' --truncated --note 'missed older hits due to limit'

# 2. Read-only: pair undistilled flawed traces with nearest grounded traces (Jaccard) and emit distillation prompt
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts distill-prompt [--min-flawed 1] [--json]

# 3. Read-only: validate project micro-skills.md (or an explicit --file)
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts micro-skills validate [--file <path>] [--json]

# 4. Explicit write: atomically apply <= 3 ops (ADD/EDIT/DELETE/NO_CHANGE) after review
#    (rewrites micro-skills.md into canonical format; non-rule # comments are not preserved;
#     pass --expect-rules-hash and --distilled-ids from distill-prompt to guard concurrent edits)
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts micro-skills apply \
  --ops '[{"op":"ADD","rule":"search truncated=true → narrow --since or run stats first"}]' \
  --expect-rules-hash <hash> --mark-distilled --distilled-ids '<id1,id2>'
```

## Reflect

After significant work, ask: what was non-obvious, what would have saved time, and which 1–2 evergreen insights deserve Layer B retention (with `--priority pinned` or `--log-ref` if applicable)?
