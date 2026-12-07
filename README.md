# Kitto

> [!NOTE]
> 这是个人自用的 AI 编程配置与工具集，规则、skills 和默认策略会随日常使用体验持续调整，不承诺向后兼容。欢迎参考或 fork 后按自己的习惯改造。

Kitto 把一套统一的工作规则、确定性 skills 和自适应模型路由带到 **Pi**、**Codex** 和 **DeepSeek Harness（DSH）**。每台机器配置一次，之后直接从项目目录启动 agent，或在 DSH Web 中打开项目即可生效。

## Kitto 提供什么

| 能力 | 说明 |
| --- | --- |
| **跨宿主规则共享** | 共用规则集中在 [config/instructions/common.md](config/instructions/common.md)，各宿主只维护自己的增量配置，避免三处重复漂移 |
| **开箱即用的确定性 Skills** | 内置 15 个共享 skills（如 `agy-consult` 独立外审、`hindsight` 跨宿主记忆、`gh-doctor` GitHub 诊断、`context-budget` 交接与审计、`dev-orchestration` 无头派发、`kitto-worktree`、`codegraph`、`tdd`、`diagnose` 等），关键步骤由脚本执行而非靠模型口头遵守 |
| **跨宿主私有记忆库** | 独立于配置仓库的 Private Memory Vault（`$KITTO_HOME/vault`），按 L1 长期洞察 / L2 短期交接 / L3 私有文档分层，支持 `kitto memory` 纯 Git 无冲突同步与提交前凭据扫描 |
| **自适应模型路由** | `kitto route` 提供零推理预检（`probe`）、UTC 峰谷避让、多池/模型级故障隔离（`report-failure`）与按角色快捷选路（`resolve`） |
| **多任务 Worktree 管理** | 按任务预览、创建、交接和清理隔离的 Git worktree，避免多 agent 踩踏同一工作区 |

## 快速开始

前提：本机已安装 **Node.js 26+** 和 **Git**。

### 1. 安装与首次配置

```bash
curl -fsSL https://raw.githubusercontent.com/phyzess/kitto/main/install.sh | sh
```

或手动克隆后安装：

```bash
git clone https://github.com/phyzess/kitto.git ~/.local/share/kitto/config
~/.local/share/kitto/config/setup.sh
```

`setup.sh` 会自动构建 runtime 并把全局命令 `kitto` 部署到 `~/.local/bin/kitto`（以及 `~/.agents/bin/kitto`），**不再需要 `npm install -g @phyzess/kitto`**。如果旧机器曾装过 npm 全局包，执行一次 `npm uninstall -g @phyzess/kitto` 即可避免覆盖全局入口。

按向导提示操作：用 ↑↓ 移动、空格勾选宿主（Pi / Codex / DSH / Agy）、Enter 确认。

- **配置来源**：选「使用默认 Kitto 配置」即可部署本仓库的规则、skills 和原生集成；已有自己的配置仓库时填 Git URL 或本地路径。
- **从本地开发仓库试跑**：已有源码 checkout 时在根目录运行 `./setup.sh` 即可本地构建并刷新 runtime（首次无 state 时用 `./setup.sh --source .`）。
- **首次生效注意**：Codex 需在 `/hooks` 中信任 Kitto 的 SessionStart hook；正在运行的 DSH 非 Desktop 服务需重启对应 profile；宿主登录与私有 MCP 凭据由本机账号自行管理。

### 2. 跨机器同步与升级 Kitto

在仓库修改配置、skills 或 Kitto 代码本身，提交并 `git push` 后，到另一台机器只需执行一条命令：

```bash
kitto update          # 预览变更，不写入
kitto update --apply  # 拉取 Git、按需增量构建并刷新 runtime，再部署规则、skills 与 MCP
```

只改了规则或 skills 时会自动跳过构建；改了 `bin/`、`lib/` 或 `integration/` 时会自动增量构建 `dist/` 并原位原子切换 `$KITTO_HOME/runtime`（保留 `runtime.previous` 回滚检查点）。需要强制重建时可加 `--rebuild`。也可以在 agent 会话里直接说「用 Kitto 检查并同步配置」。

### 3. 升级宿主 CLI（显式、只升到基线）

`kitto update` 不会自动升级 Pi / Codex / DSH；宿主升级通过独立命令显式执行，默认只升到 Kitto 已验证基线：

```bash
kitto hosts          # 查看当前版本、Kitto 基线与升级命令
kitto hosts --apply  # 将低于基线的已选宿主升到基线
```

可用 `--host NAME` 限定单个宿主，`--version X.Y.Z` 显式覆盖版本（非基线版本会提示未经验证）。升级后重启宿主生效。

## 常用命令速查

| 命令 | 用途 |
| --- | --- |
| `kitto setup` | 交互式首次安装或重配宿主与工作区（加 `--dry-run` 预览，`--recover` 回滚 runtime） |
| `kitto update [--apply]` | 拉取配置源、刷新 Kitto runtime 并重新部署规则、skills 与 MCP |
| `kitto status` | 查看当前已部署提交、`kitto-node` 启动器健康状态与 CodeGraph 索引状态 |
| `kitto hosts [--apply]` | 核对或升级已选宿主 CLI 到 Kitto 验证基线 |
| `kitto deps` / `kitto versions` | 检查 skills/MCP 依赖的本机可执行文件与工具版本 |
| `kitto route probe` / `resolve` | 采集池健康与价格窗口快照，并按角色/层级/宿主解析推荐路由 |
| `kitto memory init` / `status` / `sync` / `resolve` | 初始化、查看状态（`--check-remote`）、纯 Git 同步或退役冲突产物（默认预览，`--apply` 写入） |
| `kitto worktree` | 盘点、预览或管理任务级 Git worktree |

## 规则与工作区分层

假设项目放在 `~/workspaces/workspace-1/repo-a`，向导询问「工作区父目录」时填 `~/workspaces`（目录尚未创建也可以）。之后在里面新建工作区、clone 仓库、开新会话即可自动生效，无需再次 setup。

| 生效范围 | 规则文件位置 | 对应 skills 目录 |
| --- | --- | --- |
| 当前账号所有项目 | `~/.local/share/kitto/global/AGENTS.md`（向导会打印实际路径） | `~/.local/share/kitto/global/.agents/skills/<名称>/SKILL.md` |
| 单个工作区下所有 repo | `~/workspaces/workspace-1/AGENTS.md` | `~/workspaces/workspace-1/.agents/skills/<名称>/SKILL.md` |
| 单个仓库（可随代码提交） | `repo-a/AGENTS.md` | `repo-a/.agents/skills/<名称>/SKILL.md` |

- **共享层 + 宿主增量**：部署时 Kitto 将 [config/instructions/common.md](config/instructions/common.md) 与 `config/<宿主>/AGENTS.md` 拼接后写入各宿主（Pi 整份写入，Codex / DSH 只更新 Kitto 标记块、保留块外本机内容）。修改通用规则只需改 `common.md`。
- **私有覆盖**：本机或团队私有的 MCP / 规则覆盖放在本机私有文件（见 `config/pi/AGENTS.private.example.md` 与 `config/pi/mcp.private.example.json`），不会混入公共仓库。

## DSH Desktop

DSH Desktop 独占 `desktop` 配置档。当前 v1 支持部署全局 `AGENTS.md`、DSH 专属 skills 与共享 `~/.agents/skills`，**不**安装 Kitto bundle、不写 `cordis.patch.yml`、不注册 workspace scope，也无需本机 `dsh` CLI 或 `pnpm`。

先启动一次 Desktop 初始化 profile，完全退出 App 后运行：

```bash
kitto setup --agents dsh --dsh-profile desktop
```

重新打开 Desktop 即可生效。需要完整 bundle、scoped 规则或 MCP 同步请改用 `--dsh-profile web`（切换 profile 前先执行 `kitto remove --apply`）。详见 [使用指南](docs/usage.md#dsh-desktop-配置档v1仅全局规则与-skills) 与 [DSH Desktop roadmap](docs/roadmap.md)。

## 文档导航

- [配置与同步指南](docs/usage.md) — 安装、更新、所有权台账、`kitto-node`、私有记忆库同步（`kitto memory`）、DSH Desktop 与故障恢复详解
- [模型路由指南](docs/model-routing.md) — 自适应预检、UTC 峰谷窗口、凭据回退、多池健康与确认门禁
- [开发任务编排](docs/orchestration.md) — T0/T1/T2 分级、模型分工、上下文成本预算与无头子任务派发
- [Pi 配置参考](docs/pi.md) — Pi 适配器、本机覆盖目录、私有 MCP 与环境变量模板
- [DSH Desktop roadmap](docs/roadmap.md) — Desktop 深度支持的阶段规划
- [版本记录](CHANGELOG.md) — 变更历史与 Unreleased 列表
