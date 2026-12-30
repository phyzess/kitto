## Codex 专属补充

- 托管规则写入 `$CODEX_HOME/AGENTS.md`（默认 `~/.codex/`）托管块内，块外归本机所有；存在 `AGENTS.override.md` 时优先于 `AGENTS.md`；skill 回退路径为 `$CODEX_HOME/skills/<name>/SKILL.md`。
- **编排与路由**：主会话沿用当前模型或由用户用 `/model` 改选；仅当当前子代理入口可指定并核实目标路由时列为可直接派发。需决定时在 Plan 模式原生询问或聊天一次问清，无交互返回待决定；无法兑现独立审查门禁时标「待外审」，不改全局通道绕过。
