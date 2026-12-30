## Antigravity CLI (`agy`) 专属补充

- 托管规则写入 `$AGY_HOME/AGENTS.md`（默认 `~/.gemini/config/`）托管块内，块外归本机所有；共享 skills 从 `~/.agents/skills/` 自动发现。
- 无独立 `grep`/`glob` 工具：读源码优先 `read_file`，检索用 `run_command` 跑 `rg`/`find`。
- **主模型与执行面**：禁改全局模型配置切换主模型；按任务形态选 `agy` 原生执行面：
  - 定向委派用 `invoke_subagent`（`flash_lite`/`flash`/`pro`/`inherit`，并行写用 `Workspace: "share"`/`"branch"`），只读验证可用 `define_subagent`（`EnableWriteTools: false`）硬隔离。
  - 多阶段扇出/批量切片用 `run_workflow`。
  - 仅用户显式 `/swarm`、已有活跃 swarm 或 T2 计划获批时按 `dev-orchestration`（原 `agy-swarm`）调用 `swarm`，禁止私自拉起。
  - 用户斜杠命令（会话内不可自调，遇触发条件明确推荐）：高难根因/并发建议 `/boost`；长时验收建议 `/goal`；跨天多里程碑建议 `/teamwork`（默认 `~/teamwork_projects/`）；T2 需求访谈建议 `/grill-me`；前端/UI 验收建议 `/browser`。
- **跨家族审查**：按**实际模型家族**判定独立性（`agy` 同时含 Google Gemini 4 与 Anthropic Claude 5.5）。严禁同家族自审；跨家族审查优先 `run-worker.ts --host agy --model <异家族>`、已获批 swarm 异家族 `@verifier` 或 `run-worker.ts --host <pi|codex>`，均不可用标「待外部审查」。
- **沙箱拆分**：工作区外路径（`~/.local/share/kitto/`、`~/.agents/`）或联网 CLI（`gh`/`glab`/`npm`）首次遇拦截后，仅拆出需越权的单条命令独立执行，勿反复重试或整段提权。
