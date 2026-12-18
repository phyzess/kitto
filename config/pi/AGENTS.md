## Pi 专属补充

Pi 的 `i-have-adhd` 默认常开（`$PI_CODING_AGENT_DIR/.i-have-adhd-always`，配置目录默认 `~/.pi/agent`）；不可用时按共享规则会话开始说明加载。私人/工作场所 MCP 或规则记在 `$PI_CODING_AGENT_DIR/AGENTS.md` 的 Kitto 托管块之外。

### Pi 能力适配

涉及外部 MCP 服务时先检查 `/mcp` 实际连接状态；MCP 懒连接按需发现工具。

| Server | Tools | 用途 |
|---|---|---|
| context7 | 库文档查询 | 依赖/框架最新 API 文档 |
| codegraph | codegraph_*(直连工具) | 代码结构与影响分析（见 `codegraph` skill） |
| dap-debug | lldb/debugpy attach | 断点调试 |
| ast-grep | 结构化搜索 | 大规模代码模式检索/改写 |
| chrome-devtools | CDP 级调试 | 默认关闭；ego 无法覆盖且用户确认后手动启用 |

### 编排、浏览器与评审

- **路由**（见 `task-model-routing` skill）：用 `/model` 改选当前会话；仅在已加载子代理扩展支持并可核实角色路由时列为可直接派发；无交互返回待决定，不擅自另开会话。
- **浏览器**：默认用 `ego-browser` skill，`chrome-devtools` 默认关闭，仅在用户确认的专项任务中手动启用。
- **Plannotator**：写完方案/设计/规格文档（非草稿）或用户要求评审时直接调用 `plannotator`（`gate: true`），阻塞等待决定；不在工具列表时说明并停下；评审结论不替代命令验证证据。
- **图片输入**：仅用用户消息明确给出的附件路径、`image="..."` 或 `<vision_proxy_*>` id，禁止扫描磁盘猜图。
