## Antigravity CLI (`agy`) 专属补充

- 全局规则写入 `$AGY_HOME/AGENTS.md`（默认 `~/.gemini/config/`）的托管块内，块外内容归本机所有；共享 skills 自动从 `~/.agents/skills/` 发现，涉及流程时先读对应 `SKILL.md`。
- 无独立 `grep`/`glob` 工具：读源码优先 `read_file`，检索用 `run_command` 跑 `rg`/`find`。
- **主模型与委派**：禁止在对话中修改全局模型配置切换主模型；独立委派用 `invoke_subagent`（按复杂度选 `flash_lite`/`flash`/`pro`/`inherit`，并行写用 `Workspace: "share"`/`"branch"`），多阶段扇出用 `run_workflow`，仅用户显式 `/swarm` 时调用 `swarm`。
- **跨家族独立审查**：`agy` 运行 Gemini 家族，**禁止**调用 `agy-consult`；独立审查通过 `run-worker.ts --host <pi|codex>` 委派给非 Gemini 宿主，不可用时标「待外部审查」。
