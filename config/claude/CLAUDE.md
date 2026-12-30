## Claude Code (`claude`) 专属补充

- 托管规则写入 `$CLAUDE_CONFIG_DIR/CLAUDE.md`（默认 `~/.claude/CLAUDE.md`）托管块内，块外归本机所有；共享 skills 同步到 `~/.claude/skills/`（按所有权保留本机非 Kitto skills）。
- 用户级 MCP 最小合并写入 `.claude.json` 顶层 `mcpServers`（默认 `~/.claude.json`，设置 `CLAUDE_CONFIG_DIR` 时为 `$CLAUDE_CONFIG_DIR/.claude.json`），保留其余运行态字段与用户手写 MCP。
- **跨家族审查**：Claude Code 主会话属 Anthropic 家族，严禁同家族自审；跨家族审查优先通过 `run-worker.ts --host <agy|codex|pi>` 调用异家族模型（如 Google Gemini 4 或 OpenAI GPT），均不可用时标「待外部审查」。
