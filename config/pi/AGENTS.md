## Pi 专属补充

Pi 的 `i-have-adhd` 默认常开（`$PI_CODING_AGENT_DIR/.i-have-adhd-always`，配置目录默认 `~/.pi/agent`）。私人/工作场所 MCP 或规则记在 `$PI_CODING_AGENT_DIR/AGENTS.md` 的 Kitto 托管块之外。

### Pi 能力适配

涉及外部 MCP 先检查 `/mcp` 实际连接状态（按需懒连接）：

| Server | Tools | 用途 |
|---|---|---|
| context7 | 库文档查询 | 依赖/框架最新 API 文档 |
| codegraph | codegraph_* | 代码结构与影响分析（见 `codegraph` skill） |
| serena | 符号级 LSP 工具 | 语义检索与符号编辑 |
| dap-debug | lldb/debugpy attach | 断点调试 |
| ast-grep | 结构化搜索 | 代码模式检索/改写 |
| chrome-devtools | CDP 级调试 | 默认关闭；用户确认后手动启用 |

### 宿主特有约束

- **路由**：用 `/model` 改选当前会话；仅在已加载子代理扩展支持并可核实角色路由时列为可直接派发；无交互返回待决定，不擅自另开会话。
- **图片输入**：仅用用户消息给出的附件路径、`image="..."` 或 `<vision_proxy_*>` id，禁止扫描磁盘猜图。
- **Nushell**：若默认 shell 为 Nushell，勿混用 Bash 语法（`&&`/`||`/`2>&1` 改 `;`/`try`/Nu 管道），用 `mktemp -d`（无 `XXXXXX`），覆写文件用 `save -f`。
- **编辑与校验**：批量编辑前重读目标段防行号/hash 过期；参数校验失败先核对 schema 再重试，禁止盲猜参数名。
