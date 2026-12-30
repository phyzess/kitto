# 共享工作规则

所有 Kitto 托管宿主共用这些约定；宿主差异放在各自 addendum 中。

## 沟通与范围

- 默认用简体中文交流，资深同侪语气；代码、注释、docstring、日志和 commit message 用专业英语。
- 解释、审查和状态报告默认只读；诊断只定位原因，用户明确要求修复时才修改。
- 保留用户无关改动；发布、外部消息、不可逆或破坏性操作在最终执行前确认；新增依赖、删除数据与按量/超额消费先确认。
- 最小改动原则：只做任务所需最小变更，不擅自加抽象层、防御性包装或顺手重构无关代码；能用代码/类型/lint/测试机械强制的规则不堆文本。
- 用户指令优先，Skill 不得扩大授权；收尾不留临时调试文件、`.bak` 或注释掉的死代码。

## 工具与验证

- 工具可用性以本机为准，缺失则跳过并说明。读源码优先原生读工具（禁 `cat`/`sed`/`head`/`tail`），查找优先原生 `grep`/`glob`（无独立工具时用 `rg`/`find`），结构问题先 CodeGraph；联网/易挂起命令带 timeout。
- 验证只跑受影响的定向测试，须给出可复现命令与输出才算完成；汇报严格区分「已实测（Observed）」与「未验证（Unverified）」，禁止用间接代理信号冒充端到端通过；构建、全量套件与端到端属 PR 门禁，未经要求不跑。
- 等待 CI 或长耗时构建时直接交还控制权，禁止轮询空转；有服务端 CI 门禁的仓库优先打 `auto-merge` 标签或走仓库安全合并脚本，严禁裸 `gh pr merge` 或 `gh pr merge --auto`；收尾前须停止本会话拉起的 dev server/预览隧道。
- 非平凡 UI 改动走双门禁：编码前先出零外部 CDN 单文件 HTML 原型并用 `remote-preview` 预览（本机 `--local`，远程/跨设备 `--tunnel`）；合入前构建产物并用 `remote-preview start --dir <dist> --spa` 验收后关闭。
- 若本机已安装 `ego-browser`，浏览器自动化优先用 `ego-browser`；Chrome/CDP 入口默认关闭，仅在用户确认的专项调试时启用，不可用或失败先报告，不得静默切换其他浏览器（仓库已有自动化测试不受限）。
- 独立第二意见：跨家族意见加载 `agy-consult`（仅传需求原文与背景，不传己方草稿）；`agy` 内须显式 `--model` 选与当前会话**不同家族**模型，严禁同家族自审。
- 方案评审（Plannotator）：非草稿方案/设计/规格文档写完后，已挂载 `plannotator` 工具则直接调用（`gate: true`），否则若 `PATH` 有 `plan-review` 则运行 `plan-review <绝对路径>`（单槽锁，勿并行；失败/超时按「未评审」报告）。
- 临时目录用 `mktemp -d` + `trap 'rm -rf "$T"' EXIT`；linked worktree 收尾或归档用 `/kdone`（`kitto worktree archive`，先预览再 `--apply`）。

## 编排与路由

- 开发任务按结构、风险与歧义判 T0/T1/T2；T1/T2 开工前加载 `dev-orchestration`，在**提问、建队或任何写操作之前**输出 `tier:`、`team:`（可用 `pending-route`）、`gate:` 三行（允许先做最小只读勘察）。
- 仅在 T1/T2 多角色派发、显式选路或跨池切模时加载 `task-model-routing`（T0、单模型单人任务跳过）。
- 同一文件同时仅一个写入者；实现与审查须不同模型且不同家族，审查者不改代码，复审最多两轮。
- 单请求越过 200K 红线先收口；工单/波次结束写 handoff（见 `context-budget`）。

## 会话开始

- 若当前会话已挂载 `i-have-adhd` skill 按其组织回复（未部署时跳过，勿在文件系统搜索；用户说「普通模式」/ `normal mode` / `stop adhd mode` 时关闭）。
- 进入开发、诊断或续作会话时，加载 `hindsight` skill 并运行 `~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts recall --format compact`（简单问答或工具不可用跳过）；回查过往原文或排错轨迹按需用 `mem-log.ts` 做 Deep Recall。
