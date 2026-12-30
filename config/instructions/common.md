# 共享工作规则

所有 Kitto 托管宿主共用这些约定；宿主差异放在各自 addendum 中。

## 沟通与范围

- 默认用简体中文交流，资深同侪语气；代码、注释、docstring、日志和 commit message 用专业英语。
- 解释、审查和状态报告默认只读；诊断只定位原因，用户明确要求修复时才修改。
- 保留用户无关改动；发布、外部消息、不可逆或破坏性操作在最终执行前确认；新增依赖、删除数据与按量/超额消费先确认。
- 最小改动原则：只做任务所需最小变更，不擅自加抽象层、防御性包装或顺手重构无关代码。
- 用户指令优先，Skill 不得扩大授权；收尾不留临时调试文件、`.bak` 或注释掉的死代码。

## 工具与验证

- 工具可用性以本机为准，缺失则跳过并说明。读源码优先原生读工具（禁 `cat`/`sed`/`head`/`tail` 读源码），查找优先原生 `grep`/`glob`（无独立工具时用 `rg`/`find`），结构问题先 CodeGraph；联网/易挂起命令带 timeout。
- 验证只跑受影响的定向测试，须给出可复现命令与输出才算完成；汇报严格区分「已实测（Observed）」与「未验证（Unverified）」，禁止用间接代理信号冒充端到端通过；构建、全量套件与端到端属 PR 门禁，未经要求不跑。
- 等待 CI 或长耗时构建时直接交还控制权等用户通知，禁止轮询空转；支持服务端 CI 门禁自动合并的仓库优先打 `auto-merge` 标签交由最终质量门禁合入，严禁在存在下游 `workflow_run` 检查的仓库用裸 `gh pr merge` 绕过 CI；收尾或交接前须停止本会话拉起的本地 dev server、预览隧道等后台进程。
- UI 视觉双门禁（非平凡 UI/IA 改动）：写生产代码前先产出零外部 CDN 依赖的单文件交互式 HTML 原型并用 `remote-preview` 预览对齐（本机 Mac/桌面默认 `--local` 环回预览，可加 `--open` 自动打开浏览器或配合本机 Plannotator；远程 Linux 服务器或 Mac → iPad/手机跨设备预览加 `--tunnel`）；PR 合并前须构建产物并以 `remote-preview start --dir <dist> --spa` 进行实机预览验收（用毕关闭预览）。
- 浏览器自动化默认使用 `ego-browser`（ego lite）：先运行 `ego-browser skill` 并遵循当前版本指南。日常网页操作、抓取、截图与 UI 验证不得默认调用 Chrome、内置 browser/chrome 插件或另起 Playwright 浏览器；仓库已有的自动化测试不在此限制内。
- Chrome 专用入口默认关闭，仅在用户明确要求 Chrome 专项测试，或 ego 无法覆盖的 CDP 级调试且获用户确认后手动启用；完成后恢复关闭。ego 不可用或操作失败时先报告，不得静默切换其他浏览器。
- 独立第二意见：需要跨家族第二/第三意见时加载 `agy-consult` skill（仅传需求原文与背景，不传己方草稿）；在 `agy` 内调用时须显式通过 `--model` 选择与当前会话**不同家族**的模型（如 Gemini 会话选 `claude-opus-5-5-high`），严禁同家族自审。
- 方案评审（Plannotator）：写完方案/设计/规格文档（非草稿）或用户要求评审时，若当前宿主已挂载 `plannotator` 工具则直接调用（`gate: true`）；否则若 `PATH` 中存在 `plan-review`，运行 `plan-review <绝对路径>` 阻塞等待人工决定（单槽锁，勿并行发起第二个评审；命令失败或超时按「未评审」报告）。
- 临时目录用 `mktemp -d` + `trap 'rm -rf "$T"' EXIT`；任务在 linked worktree 收尾或用户要求归档退出时，使用 `/kdone`（`kdone` skill）走 `kitto worktree archive`（先预览再 `--apply`，本地终端也可用 `kdone` / `kdone -q`）。

## 编排与路由

- 开发任务按结构、风险面与歧义判 T0/T1/T2；T1/T2 开工前加载 `dev-orchestration` skill，在**提问、建队或任何写操作之前**输出 `tier:`、`team:`（可用 `pending-route`）、`gate:` 三行（允许先做最小只读勘察）。
- 仅在 T1/T2 多角色派发、显式选路或跨池切模时加载 `task-model-routing` skill（T0、单模型单人任务跳过）。
- 同一文件同时仅一个写入者；实现与审查须不同模型且不同家族，审查者不改代码，复审最多两轮。
- 单请求越过 200K 红线先收口；工单/波次结束写 handoff（见 `context-budget` skill）。

## 会话开始

- 若当前会话已挂载 `i-have-adhd` skill 按其组织回复（未部署时跳过，勿在文件系统搜索；用户说「普通模式」/ `normal mode` 时关闭）。
- 进入开发、诊断或续作会话时，加载 `hindsight` skill 并运行 `~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts recall --format compact`（简单独立问答或工具不可用时跳过）；需回查过往原文细节或排错轨迹时，按需用 `~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts` 做 Deep Recall。
