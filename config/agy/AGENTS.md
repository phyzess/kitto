## Antigravity CLI (`agy`) 专属补充

- 全局规则写入 `$AGY_HOME/AGENTS.md`（默认 `~/.gemini/config/`）的托管块内，块外内容归本机所有；共享 skills 自动从 `~/.agents/skills/` 发现，涉及流程时先读对应 `SKILL.md`。
- 无独立 `grep`/`glob` 工具：读源码优先 `read_file`，检索用 `run_command` 跑 `rg`/`find`。
- **主模型与执行面路由**：禁止在对话中修改全局模型配置切换主模型；按任务形态选择 `agy` 原生执行面：
  - 定向委派用 `invoke_subagent`（`flash_lite`/`flash`/`pro`/`inherit`，并行写用 `Workspace: "share"`/`"branch"`），只读验证/调研可用 `define_subagent`（`EnableWriteTools: false`）硬隔离写权限。
  - 多阶段扇出、结构化汇总或批量切片用 `run_workflow`。
  - 仅用户显式 `/swarm`、会话已有活跃 swarm 或 T2 计划获批时按 `dev-orchestration`（原 `agy-swarm` 规则）调用 `swarm`，禁止私自拉起。
  - 用户专属斜杠命令（会话内不可自调，须在开工声明或发现触发条件时明确推荐）：单轨高难根因/并发/算法建议 `/boost`；仓内长时验收到完成建议 `/goal`；跨天多里程碑项目建议 `/teamwork`（提醒默认目录为 `~/teamwork_projects/`）；T2 需求歧义访谈建议 `/grill-me`；前端/UI 验收建议 `/browser`。
- **跨家族独立审查**：按**实际模型家族**判定独立性（`agy` 同时含 Google Gemini 4 与 Anthropic Claude 5.5 两个独立配额族）。严禁同家族自审；跨家族审查优先用 `run-worker.ts --host agy --model <异家族模型>`、已获批 swarm 的异家族 `@verifier`，或 `run-worker.ts --host <pi|codex>`，均不可用时标「待外部审查」。
- **沙箱拆分**：工作区外路径（如 `~/.local/share/kitto/`、`~/.agents/` 写状态）或需联网 CLI（`gh`/`glab`/`npm` 等）在沙箱内首次遇权限/网络拦截后，将需越权的单条命令拆出独立执行，勿在沙箱内反复重试或整段提权。
