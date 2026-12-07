---
name: kitto
description: Maintain Kitto configuration, host sync, updates, memory vault, and worktrees through the installed Kitto CLI.
---

# Kitto

Always invoke Kitto through its bound launcher and runtime paths (never bare `node`, PATH `kitto`, or a source checkout):

```sh
KITTO_NODE KITTO_RUNNER status
KITTO_NODE KITTO_CLI --help
KITTO_NODE KITTO_CLI route --help
```

## Rules

1. Start read-only: run `KITTO_NODE KITTO_RUNNER status` or preview before any `--apply` mutation; require explicit user confirmation before applying writes, updates, or removals.
2. Use `KITTO_NODE KITTO_CLI <subcommand> --help` for exact flags (`sync`, `update`, `hosts`, `memory`, `worktree`, `route`, `scope`, `recover`, `remove`).
3. Put cross-machine changes in the Kitto source checkout and re-sync; keep machine-local secrets and private notes outside Kitto's managed blocks.
4. Report conflicts, dirty checkouts, or required host reloads directly; never force-overwrite or auto-delete unmanaged user files.
