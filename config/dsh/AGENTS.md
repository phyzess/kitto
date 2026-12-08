## DeepSeek Harness (DSH) 专属补充

- 托管规则写入 `$DSH_HOME/AGENTS.md`（共享 skills 位于 `~/.agents/skills/`，宿主回退目录为 `$DSH_HOME/skills/`）。
- 调用 `mcp__codegraph__*` 必须传绝对 `projectPath`。
- 多代理与路由：以会话内实际注册/授权状态为准（`list_subagent_models` 不代表账号或数据授权）；修改 provider/allowlist 须开新会话生效；默认干净 `subagent`，仅需延续判断才用 `subagent_fork`；队长不写产品代码也不自审；T1/T2 路由预检与 `kitto route resolve` 见 `task-model-routing` skill。
- 用量审计与交接：通过 `~/.agents/bin/kitto-node ~/.agents/skills/context-budget/scripts/host-usage.ts --hosts dsh` 与 `handoff.ts` 执行（见 `context-budget` skill）。
