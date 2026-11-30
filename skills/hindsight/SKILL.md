---
name: hindsight
description: Agent-curated project memory — retain and recall key insights across sessions. Load at session start and after resolving non-trivial issues.
---

# Hindsight — Agent-Curated Project Memory

Hindsight is persistent, agent-curated memory for this project. It stores one JSON object per line at `<project_root>/.pi/hindsight.jsonl`; it does not require the Pi hindsight extension.

```json
{"timestamp":"2026-07-15T10:00:00.000Z","context":"refactoring auth module","insight":"JWT validation happens in middleware/auth.ts:42","tags":["auth","jwt"],"file_paths":["src/middleware/auth.ts"]}
```

## When to RETAIN

Write a memory when you discover something that took non-trivial effort, will save a future agent significant time, records a project-specific convention, or explains a confusing fix. Do not retain obvious facts that grep or the code graph reveals quickly.

```bash
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts add \
  --context '<brief context>' \
  --insight '<the insight>' \
  --tags 'tag1,tag2' \
  --files 'path/to/file.ts'
```

The `--tags` and `--files` values are comma-separated; empty items are ignored. Add `--json` when the written entry is needed as machine-readable output.

## When to RECALL

At session start, and whenever memory may be relevant, load the latest 20 entries:

```bash
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts recall --limit 20
```

For a specific area, search the context, insight, tags, and file paths:

```bash
~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts search '<keyword>' --limit 10
```

Both commands default to the nearest ancestor of the current directory containing a `.git` entry (file or directory); if none exists, they use the current directory. Use `--dir <repo>` to override this. Missing memory is an empty result, and damaged lines are skipped with a stderr warning.

## When to REFLECT

After significant work, ask:

1. What did I learn that was not obvious?
2. What would have made this task faster to understand?
3. Which one or two insights should be retained?

## Relationship to `atlas/`

`atlas/` is optional. Hindsight stores judged, strategic insights; `atlas/session-notes/` stores automatic session summaries; `atlas/BOOTSTRAP.md` can load recent Hindsight entries; and `atlas/scripts/task-registry.ts` tracks task identity and recovery candidates. Do not duplicate the roles.
