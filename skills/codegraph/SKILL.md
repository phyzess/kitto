---
name: codegraph
description: Use CodeGraph, when available and indexed, for code structure, call graphs, and impact analysis.
---

# codegraph

Use CodeGraph MCP tools for structural questions when exposed in the current session and the repo has a `.codegraph/` index. If unavailable, unindexed, or failing, fall back to native search/read/LSP; do not install or configure CodeGraph as a side effect.

- **DSH**: tools are prefixed `mcp__codegraph__*`; pass absolute `projectPath` on every call.
- **Pi/Codex/Agy**: tools may be unprefixed; use whatever subset is exposed. Run `codegraph init` manually if a repo needs indexing.

## When to Use (before grep/rg/read)

- **Explore unknown area**: `codegraph_explore` (symbols + source + call paths in one shot)
- **Symbol & call chain**: `codegraph_node` (source + callers/callees/dependents)
- **Search / callers / callees**: `codegraph_search`, `codegraph_callers`, `codegraph_callees`
- **Blast radius**: `codegraph_impact`; for affected test files use CLI `codegraph affected <files>` (not an MCP tool in 1.6.x)
- **Index inspection**: `codegraph_files`, `codegraph_status`

Do NOT use for reading known file paths, file ops, editing, or running builds/tests.
