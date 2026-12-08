---
name: agy-consult
description: Ask the local Google Antigravity CLI (agy) for an independent second opinion, plan, or design, diff, or copy review. Use when the user asks for another perspective, requests Gemini or agy, or a T2 task needs a cross-family third opinion.
---

# agy-consult

Run the local signed-in Antigravity CLI (`agy`) in print mode via `run-worker.ts --host agy` for an independent second opinion.

## Interface

```sh
~/.agents/bin/kitto-node ~/.agents/skills/dev-orchestration/scripts/run-worker.ts \
  --host agy -C /abs/repo [--model MODEL] [--effort LEVEL] [--timeout DUR] [-r CONV] [--json-schema FILE] [--json] "PROMPT"
```

- `--model` accepts a full `agy models` ID (e.g. `gemini-4-neon-high`, `claude-opus-5-5-high`). Inside an `agy` session, **always pass a `--model` from a different model family** than the current session (same-family read-only self-invocation is blocked).
- Defaults to read-only (`--mode read-only`, best-effort allow/deny settings, not a security sandbox); pass `--mode write` only when explicitly asked to edit files.
- Piped stdin is appended to the prompt (keep prompts ≤100 KiB; narrow diffs or let `agy` read files via `-C`). Use `-r <conv-id>` for revision rounds.

## Recipes

- **Independent plan** (pass original requirements/constraints only, never your own draft):
  `~/.agents/bin/kitto-node ~/.agents/skills/dev-orchestration/scripts/run-worker.ts --host agy -C /abs/repo --model <cross-family-id> "Requirements: ... Constraints: ... Produce one implementation plan with tradeoffs."`
- **Diff review**:
  `git diff origin/main...HEAD | ~/.agents/bin/kitto-node ~/.agents/skills/dev-orchestration/scripts/run-worker.ts --host agy -C /abs/repo --model <cross-family-id> "Review this diff for correctness risks only. Quote line numbers."`
- **Revision round**: add `-r <conv-id>` with the specific disagreement.

## Rules

- Verify every concrete claim against the repository before adopting it; never paste secrets or full env dumps.
- Empty answer with `SUCCESS` usually means a denied tool call—pipe needed context or check read-only scope. If `agy` is missing, sign in with `agy` or set `AGY_BIN`.
