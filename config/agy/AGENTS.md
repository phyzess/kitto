## Antigravity CLI (`agy`) 专属补充

- `agy` 的全局配置目录默认为 `~/.gemini/config/`（可通过 `AGY_HOME` 覆盖）；本段由 Kitto 写入 `$AGY_HOME/AGENTS.md` 的标记块内，块外内容保持本机所有。
- `agy` 原生自动发现 `~/.agents/skills/` 中的共享 skills，并使用渐进式披露（默认仅注入 `name` 与 `description`）；涉及对应流程时必须主动读取该 skill 的 `SKILL.md` 再执行。
- `agy` CLI 提供 `read_file` / `edit_file` / `write_file` / `run_command`，无独立 `grep` / `glob` 工具：读源码优先 `read_file`，代码检索通过 `run_command` 使用 `rg` / `find`。

### 编排与模型路由边界

- **主会话模型**：`agy` 没有在会话内通过工具切换主模型的能力（由用户在 CLI/设置中选定）；不要尝试在对话中用命令修改全局模型配置。
- **原生子代理与工作流**：
  - 独立委派任务优先使用 `invoke_subagent`，按角色复杂度选择 `Model` 档位：`flash_lite`（纯扫描/机械整理）、`flash`（定向只读调研/简单验证）、`pro`（复杂实现/根因分析）、`inherit`（默认继承当前模型）。并行修改时用 `Workspace: "share"` 或 `"branch"` 隔离工作区。
  - 多阶段或批量扇出编排使用 `run_workflow`（需先读 `run-workflow` skill）。
  - 仅在用户显式触发 `/swarm` 或已有活跃 swarm 时调用 `swarm` 工具；不得自行拉起 swarm。
- **跨家族独立审查**：`agy` 运行 Gemini 家族模型，**禁止**调用 `agy-consult`（会形成同家族自调）；T1/T2 独立审查优先通过 `dev-orchestration` 的 `run-worker.ts --host <pi|codex>` 委派给非 Gemini 宿主，不可用时标注「待外部审查」并附上改动摘要与风险点。
