## Claude Code (`claude`) 专属补充

- 全局规则写入 `$CLAUDE_CONFIG_DIR/CLAUDE.md`（默认 `~/.claude/CLAUDE.md`）的托管块内，块外内容归本机所有；共享 skills 同步到 `~/.claude/skills/`（按所有权保留本机已有非 Kitto skills），涉及流程时先读对应 `SKILL.md`。
- 用户级 MCP 由 Kitto 最小合并写入 `.claude.json` 顶层 `mcpServers`（默认 `~/.claude.json`，设置 `CLAUDE_CONFIG_DIR` 时为 `$CLAUDE_CONFIG_DIR/.claude.json`），保留其余运行态字段与用户手写 MCP。
- 优先使用原生读/检索工具（`Read` / `Grep` / `Glob`），避免用 `Bash` 调 `cat`/`sed`/`head`/`tail` 读源码。
- **跨家族独立审查**：Claude Code 主会话属 Anthropic 家族，严禁同家族自审；跨家族审查优先通过 `run-worker.ts --host <agy|codex|pi>` 调用异家族模型（如 Google Gemini 4 或 OpenAI GPT），均不可用时标「待外部审查」。
