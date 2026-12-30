---
name: dev-orchestration
description: 开发任务编排：当用户要求实现功能、修复 bug、重构、迁移、写测试、做代码审查，或要求多模型/多角色分工时使用。判定 T0/T1/T2，决定单 agent 还是多角色团队、模型路由、质量门禁与升级条件。
---

# dev-orchestration

开发任务的执行形态由**结构、风险面、歧义**决定，不由行数决定。先把任务归到 T0/T1/T2，再分配角色和模型。

- Headless worker 委派统一用 `~/.agents/bin/kitto-node ~/.agents/skills/dev-orchestration/scripts/run-worker.ts --host <pi|codex|agy|claude> -C <dir> ...`（`--json` 输出结构化结果；退出码 `0` 成功、`1` 失败/超时/信号、`2` 用法错误、`64` 未知参数）。大 PR 跨家族 diff 审查优先用同目录 `review-diff.ts -C <dir> --base <ref> --host <pi|codex|agy|claude> --model <异家族模型>` 自动按 `<=90KB` 分片（Pi 自动启用 `--no-tools --effort low` 纯 Markdown 审查，规避工具循环超时与大 diff 静默截断）。

## 0. 开工声明（硬门禁）

收到开发任务后，在**提问、建队或任何写操作之前**输出三行：

- `tier:` 级别与触发的结构/风险面
- `team:` 角色与模型、`none`，或 `pending-route`（待路由预检后填实）
- `gate:` 项目流程要求（ready 状态、负责人确认、PR 门禁）

允许先做最小只读勘察；级别变化时写「分级修正：X → Y」并说明理由。需求歧义按 T2 记并把缺失写进 `gate`。T1/T2 写 `team: none` 须说明理由并等用户确认。项目流程优先于本 skill。

## 1. 分级

| 级别 | 判定（命中即升级） | 执行形态 |
| --- | --- | --- |
| T0 | 单一接缝、无风险面、需求明确、现有测试覆盖 | 主 agent 直接做 + 自测 |
| T1 | 跨 2+ 模块/接缝；需新增测试；改公开行为；无风险面 | 实现 → 验证 → 异家族独立审查 |
| T2 | schema/迁移/鉴权/支付/并发/安全/破坏性数据；需求歧义；跨服务；原因不明的性能/偶发故障；长时运行 | 需求 → 实现 → 验证 → 审查 → 集成 |

文件数/行数只估预算不分级；拿不准时向上取一级。

## 2. 角色与协作规则

角色：`方案/需求`（拆解、验收、风险）、`实现`（代码与测试）、`批量`（机械改动/扫描）、`验证`（复现与证据，不改产品代码）、`审查`（独立判断，不改代码）、`集成`（合 diff、验证、报告）。

- **独立性**：按实际模型与家族核验；同家族复核不算独立审查，无法兑现时标「待外审」。单模型宿主（如 Codex）T2 只做实现与验证，保留「待外部审查」，不改全局配置绕过。配额不足时**禁止静默降级为弱模型**顶替审查或最终把关，应暂停或标「待强模复核」。
- **所有权**：同一文件同时仅一个写入者；并行写入者 ≤2 且 `inScope` 不相交。
- **最小编排**：单轨 T0/T1 由当前会话主 agent 直接实现并验证；仅在并行拆分、上下文隔离或跨家族审查时派子代理。多写入者编排时队长专职调度与集成。
- **路由与故障**：多角色派发/跨池切模按 `task-model-routing` skill 跑 `kitto route probe --allow-network` + `resolve`；按**吞吐-杠杆倒置**选模（大吞吐实现/跑测/采集、协调与监控用中轻高配额模型或脚本；低吞吐审查/冷启动审计/最终把关用强推理异家族模型，顶级配额模型禁用于大吞吐写任务）。配额/限流/上游故障立刻 `kitto route report-failure` 横向切同档可用池，质量连续失败才升级档位并重确认。热缓存长会话不在峰时中途换模。

## 3. DAG 与任务合同

- Feature：`requirements(T2) → implementation → verification → review → integration`（`review` 不通过则 `repair → review`，最多两轮）。
- Bugfix：`reproduce → root-cause → implementation → verification → review → integration`（无法复现则停）。
- 等价重构（Refactor）：`baseline-logic-map → countable-parity-ledger → safety-net → implementation → cold-start-bidirectional-audit(omission+excess) → verification → review → integration`（动手前先按第一性原理梳清现网分支与真实时序、建可数前后对照账本，防两头 Mock 自证；验收须冷启动双向检查「遗漏 + 过度」，能机械化的不变量优先下沉为 lint/单测而非长文档）。
- 迁移/批量：`inventory → implementation(不相交目录并行) → verification → review → integration`。

合同必填：
- 实现/修复：`objective`、`acceptance`、`verify`（真实可跑命令）、`inScope` / `outOfScope`。
- 验证：`objective` + 命令 + 期望结果（不改产品代码）。
- 审查：`objective` + 范围 + `verdict`（`pass`/`needs_revision`/`reject`）与 `findings`（`file`、`line`、`severity`、`requiredFix`）。

## 4. Antigravity (`agy`) 执行面与 Swarm

- 定向委派用 `invoke_subagent` / `define_subagent`（只读验证设 `EnableWriteTools: false`，并行写用 `Workspace: "share"`/`"branch"`）；多阶段扇出用 `run_workflow`；推荐用户专属斜杠命令 `/boost`、`/goal`、`/teamwork`、`/grill-me`、`/browser`。`agy` 会话内写任务优先原生 `invoke_subagent` / `swarm`，避免套娃 `run-worker.ts --host agy` 触发权限拦截；跨家族只读审查再走 `run-worker.ts` 或异家族 `@verifier`。
- **Swarm（`agy-swarm`）硬门禁**：仅在用户显式 `/swarm`、会话已有活跃 swarm 或 T2 计划获批时调用 `swarm{action:"add"}`，禁止私自拉起。
  - 每个 worker brief 含 `objective`、`inScope`/`outOfScope`、`verify`；多写者用 `workspace:"share"`，只读和 `@verifier` 用 `workspace:"inherit"`；多个不相交文件的实现子任务若需复用前期勘察上下文，可用热 `fork`（`fork:"coordinator"`）减少冷启动重复读仓。
  - **层级与配额边界（防裂变失控）**：严格 depth-1 扁平分工——worker 未经主控明确授权禁止继续嵌套拉起孙代子 helper，且禁止私自切换至其他配额池（如 3P Claude）；高吞吐常规实现默认用 `medium` 档位（如 `carbon-medium`），仅根因/架构攻坚升 `high`。
  - 独立 `@verifier` 须 pin 异家族模型（在计划中披露），不改产品代码，复审最多 2 轮。
  - 配额告警/失败时先 `kitto route report-failure`，再用 `swarm{action:"model", name, model}` 原地切模（不 `kill`+`add`）；**绝不在分支 fetch/merge/push 前 `kill` 撞配额的 `workspace:"share"` worker**（`kill` 会永久销毁其 worktree）。若临时切到后台 headless `run-worker.ts` 续作，在看板标注 `[headless-active]` 避免 `monitor` 反复误报 `[stall]` 唤醒已限流 worker。
  - 收尾前要求 `[done]` 带 `commandsRun` + 退出码，合入隔离改动并验证后再 `kill` 已完成 worker。

## 5. 证据、升级与报告

- 无命令证据（`commandsRun` + 退出码 + `changedPaths`）不算完成；集成前执行最小改动核对（minimal-diff check），确认 diff 未越出 `inScope` 且无多余抽象/防御性包装层。完成态汇报须严格区分「已实测（Observed）」与「未验证（Unverified）」，明确标注验证层级（自动化单测 / 核心冒烟 / 全量实机 E2E），严禁以间接代理信号（如 pending 消失、Promise resolve）冒充端到端通过；重复性实机/E2E 采集优先下沉给轻量模型 + 确定性脚本，主控负责核验。
- 同一门禁连败 2 次、发现新风险面、需求冲突或 findings 冲突时升级；需追加预算、业务决策、删数据/发布/加依赖时停下交还用户。收尾或终止 E2E worker 前清理对应 worktree 拉起的预览/dev 进程，且勿在低核自托管 CI 跑全量 E2E 期间并发打满本机 Chromium。
- **PR 合并与两段式 CI 硬门禁**：严禁仅凭第一段 workflow（如 `static-and-build`）变绿即合并 PR。当仓库存在 `workflow_run` 触发的下游 E2E/质量门禁（尤其是无 GitHub Pro branch protection 强锁的私有仓）时，**推荐优先使用服务端 CI 门禁驱动的 `auto-merge` 标签**（仅在 `HEAD_SHA` 的全部上下游必检均 `completed/success` 后由最终 `quality` / labeled 门禁自动合入，零轮询空转）；**严禁执行裸 `gh pr merge` 或盲开 GitHub 原生 `--auto` 合并**绕过下游检查。若需本地手动合并，须使用仓内带全量必检校验的安全封装（如 `pnpm pr:merge`）或显式带 `--match-head-commit <SHA>` 且已通过 watch 脚本（如 `pnpm pr:watch`）确认全部必检 `completed/success`；合并后须核查主干自动部署流水线（如 `deploy-staging`）结果，未变绿前不得宣告完成。
- 完成报告含：1) 一句话结果 + 改动文件；2) 已实测项（Observed：验证命令与输出）；3) 未验证项（Unverified）与未覆盖风险；4) 需用户决策项（如有）。

### 跨家族审查盲区核查清单

异家族审查（`review-diff.ts` / `@verifier` / `run-worker.ts`）除通用正确性外，须逐项核查以下高频盲区：

- **生产非 Mock 默认路径**：核查非测试/非 mock 环境下默认数据源、鉴权、环境变量与异常分支是否真实贯通，防两头 Mock 自证。
- **兄弟模块布局与宽度一致性**：横向对比同级页面、设置子模块与卡片的容器宽度、断点、留白与滚动区，避免单页漂移。
- **副作用与生命周期清理**：核查 `useEffect`、事件监听、定时器、`AbortController` 与本地预览/子进程在卸载或依赖变更时的 cleanup，防竞态回写与泄漏。
- **冷启动存储与状态副作用**：核查首次空库、IndexedDB / `localStorage` 缺失或旧 schema 迁移时的冷启动初始化路径，防阻塞渲染或写入脏状态。
- **新增路由与离线 Service Worker 同步**：核查新增页面或工作台顶层路由是否已同步注册到离线 Service Worker 白名单/壳路由，并优先沉淀为自动化单测机械化守卫。

## 6. UI 视觉双门禁（Pre-code 原型 + Pre-merge 实机预览）

凡涉及非平凡 UI、信息架构（IA）、导航壳层、核心布局或视觉改版的 T1/T2 任务（纯文案微调与单点样式 bugfix 除外），须执行双阶段视觉门禁（`remote-preview` 自动识别环境：本机 Mac/桌面默认 `--local` 零外网环回预览，可加 `--open` 拉起本机浏览器；远程 SSH/无头 Linux 服务器默认 `--tunnel`；从本机 Mac 预览到 iPad/手机显式传 `--tunnel`）：

1. **Pre-code 交互式 HTML 原型**：动工写生产代码前，先在 scratch/临时目录产出**零外部 CDN 依赖**的单文件交互式 HTML 原型（内联 CSS/JS，覆盖核心交互状态、响应式断点与兄弟页面对齐），用 `remote-preview start --file <prototype.html>`（本机 Mac 可加 `--local --open` 或配合本机 Plannotator；远程/跨设备用 `--tunnel`）拉起预览对齐，与用户确认视觉与交互后再落生产代码。
2. **Pre-merge 实机 SPA 预览**：实现、单测与异家族审查通过后、合并 PR 前，须执行生产构建（如 `pnpm build`）并用 `remote-preview start --dir <dist> --spa`（本机 Mac 自动/显式 `--local --open`，远程服务器或 iPad/手机加 `--tunnel`）启动真实构建产物的实机预览，在真实浏览器检查首屏渲染、深链接刷新（如 `/settings/capabilities`）、缺失静态资源 404 与兄弟页面宽度/布局一致性；验收完毕立即停止预览（`remote-preview stop <name>`）。
