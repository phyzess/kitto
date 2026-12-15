# CLI 工具与 Git 快捷方式速查手册

本手册对应 Kitto `config/dotfiles/` 管理的跨平台命令行环境（macOS / Linux / Windows，Zsh + Nushell）。

---

## 一、核心工具与日常用法

### 1. `delta`（Git diff 增强）
已自动接管 `git diff`、`git show`、`git log -p`、`git add -p` 和 `lazygit`，无需手动调用。

| 操作 | 用法 / 快捷键 | 说明 |
| --- | --- | --- |
| 跳转改动文件 | `n` / `N` | 在 diff 分页器中跳到下一个 / 上一个文件（已开启 `navigate = true`） |
| 临时左右分栏 | `git -c delta.side-by-side=true diff` | 宽屏审阅大改动时使用 |
| 行号与超链接 | 自动启用 | 支持终端点击文件路径跳转 |

### 2. `eza`（目录列表，替代 `ls` / `lsd`）
Zsh 中已替换 `ls`；Nushell 中保留内置结构化 `ls`，用 `ll`/`la`/`lt` 调用 `eza`。

| 命令 | 实际行为 | 适用场景 |
| --- | --- | --- |
| `ls`（Zsh） | `eza --icons=auto --group-directories-first` | 日常简洁列出 |
| `ll` | `eza -alh --icons=auto --git --group-directories-first` | 查看权限、大小、**Git 状态列** |
| `la` | `eza -a --icons=auto --group-directories-first` | 查看含隐藏文件的目录 |
| `lt` | `eza --tree --level=2 --icons=auto --git-ignore` | 2 层目录树（自动过滤 `.gitignore` 噪音） |
| 进阶：按时间排 | `eza -l --sort=modified` | 找最近改动的文件 |
| 进阶：深层树 | `eza --tree --level=3 --git-ignore` | 查看更深层项目结构 |

### 3. `bat`（文件高亮查看，替代 `cat`）
- **Zsh**：`cat <file>` 已映射到 `bat --paging=never`（脚本或管道需要原版时用 `command cat`）；`man <cmd>` 自动走 `bat` 高亮。
- **Nushell**：`catf <file>` 调用 `bat`（保留 `open` 读取结构化数据）。

| 用法 | 说明 |
| --- | --- |
| `bat -r 10:50 file.ts` | 只看第 10–50 行 |
| `bat -d file.ts` | 只看相对 Git HEAD 有改动的代码块（带上下文） |
| `bat -l json` | 从管道读入并按 JSON 语法高亮（如 `curl ... \| bat -l json`） |
| `Ctrl+T`（Zsh `fzf`） | 模糊找文件时右侧自动带 `bat` 前 200 行高亮预览 |

### 4. `atuin`（智能命令历史 + 多设备加密同步）
已按 `--disable-up-arrow` 集成：**方向键 `↑`** 保持原习惯，**`Ctrl+R`** 打开 `atuin` 面板。

| 操作 | 用法 | 说明 |
| --- | --- | --- |
| 检索历史 | `Ctrl+R` | 模糊匹配历史命令 |
| 切换过滤范围 | 面板内再按 `Ctrl+R` | 在「当前目录 / 当前会话 / 全局 / 本机」之间切换 |
| 填入命令行 | `Enter` | 仅填回不立即执行（防误触），确认后再按一次 `Enter` 执行 |
| 导入旧历史 | `atuin import auto` | 本机首次使用执行一次，导入现有 Zsh/Nushell 历史 |
| 开启跨设备同步 | `atuin register -u <user> -e <email>` | 注册后执行 `atuin key` 备份加密密钥 |
| 其他设备同步 | `atuin login -u <user>` | 输入密码与加密密钥后自动后台同步（手动同步：`atuin sync`） |

### 5. 其他高频联动工具

| 命令 | 工具 | 常用方式 |
| --- | --- | --- |
| `lg` | `lazygit` | 终端 Git TUI，diff 视图已接 `delta` |
| `yy` | `yazi` | 终端文件浏览器，按 `q` 退出后 Shell 自动 `cd` 到停留目录 |
| `z <关键词>` | `zoxide` | 智能跳转高频目录（如 `z kitto`） |
| `rg <模式>` | `ripgrep` | 极速全文检索（自动遵守 `.gitignore`） |
| `fd <文件名>` | `fd` | 极速文件查找（Zsh `fzf` `Ctrl+T` 默认后端） |
| `hx <文件>` | `helix` | 默认终端编辑器（`$EDITOR` / `$VISUAL`） |
| `mise` + `uv` | 运行时管理 | 统一管理 Node / Go / Python / CLI 工具（替代 `pyenv` / `conda`） |

---

## 二、Git 快捷方式与默认行为

### 1. Shell 短别名（Zsh 与 Nushell 完全一致）

| 分类 | 别名 | 等价命令 | 说明 |
| --- | --- | --- | --- |
| **查看** | `g` | `git` | 通用前缀 |
| | `gst` | `git status -sb` | 精简分支与状态 |
| | `gd` | `git diff` | 工作区改动（`delta` 高亮） |
| | `gds` | `git diff --staged` | 已暂存改动 |
| | `glog` | `git lg` | 最近 20 条彩色分支图谱日志 |
| **暂存与提交** | `ga` | `git add` | 暂存指定文件 |
| | `gaa` | `git add --all` | 暂存全部改动 |
| | `gc` | `git commit` | 打开 `$EDITOR` 提交 |
| | `gcm` | `git commit -m` | 行内提交信息 |
| | `gca` | `git commit --amend` | 修正上次提交 |
| **远程同步** | `gp` | `git push` | 推送（新分支自动建上游） |
| | `gpf` | `git push --force-with-lease` | 安全强推（避免覆盖他人提交） |
| | `gl` | `git pull` | 拉取（默认 `--rebase` + `autoStash`） |
| | `gf` | `git fetch --prune` | 拉取并清理已删远端分支 |
| **分支与暂存栈** | `gco` | `git checkout` | 切换分支/恢复文件 |
| | `gsw` | `git switch` | 切换分支 |
| | `gswc` | `git switch -c` | 创建并切换新分支 |
| | `gb` | `git branch` | 查看/管理分支 |
| | `grb` | `git rebase` | 变基 |
| | `gsta` | `git stash push` | 暂存当前改动 |
| | `gstp` | `git stash pop` | 弹出最近暂存 |

### 2. Git 原生 `[alias]`（任何终端/脚本通用）
- `git st`：`status -sb`
- `git co` / `git sw` / `git br` / `git ci`
- `git lg`：带图谱、相对时间、作者的最近 20 条日志
- `git last`：查看最近一次 commit 的改动统计（`log -1 HEAD --stat`）
- `git unstage <path>`：取消暂存（`restore --staged`）

### 3. 已启用的现代 Git 默认项
- `init.defaultBranch = main`
- `push.autoSetupRemote = true`（新分支直接 `gp` 即可）
- `pull.rebase = true` + `rebase.autoStash = true` + `rebase.autoSquash = true`
- `fetch.prune = true` + `fetch.pruneTags = true`
- `diff.algorithm = histogram` + `diff.colorMoved = default` + `merge.conflictStyle = zdiff3`
- `rerere.enabled = true`（自动记住并复用已解决的冲突）
- `branch.sort = -committerdate`（`gb` 按最近活跃排序）

---

## 三、Shell 辅助命令与包管理器别名

| 命令 | 说明 |
| --- | --- |
| `copyfile <file>` | 将文件内容复制到系统剪贴板（自动适配 `pbcopy` / `wl-copy` / `xclip` / `clip.exe`） |
| `copypath [path]` | 将当前目录或指定路径的绝对路径复制到剪贴板 |
| `yy` | 启动 `yazi` 并在退出时切换当前工作目录 |
| `kitto-nu-refresh` | （Nushell）升级 `starship`/`zoxide`/`atuin`/`mise` 后刷新 `autoload/` 缓存 |
| `pp` / `ppi` / `ppa` / `ppr` / `pps` / `ppt` / `ppb` / `ppe` | `pnpm` / `install` / `add` / `remove` / `start` / `test` / `build` / `exec` |
| `y` / `yi` / `ys` / `yb` | `yarn` / `install` / `start` / `build` |
| `nrs` / `nrc` / `ncls` | `nr start` / `nr commits` / `npm run clean:all` |

---

## 四、跨设备同步与隐私边界（macOS / Linux / Windows）

### 同步命令
- **本机预览**：`kitto sync --dotfiles`
- **本机启用并应用**：`kitto sync --dotfiles --apply`
- **新设备（macOS / Linux）**：`./setup.sh --dotfiles`
- **新设备（Windows PowerShell）**：`.\setup.ps1 --dotfiles`
- **日常更新**：`kitto update --apply`（记住 `--dotfiles` 开关状态后自动同步）

### 永不入库的本机私有文件（含凭证与机器差异）
Kitto 只同步 `config/dotfiles/` 中的共享模板，并通过 ownership 校验与 `# kitto:begin ... # kitto:end` 块保护本机内容；所有 token、工作身份与机器专有路径留在以下私有文件中（建议权限 `0600`）：

| 领域 | 本机私有位置 | 存放内容 |
| --- | --- | --- |
| Git | `~/.gitconfig`（managed block 之外） | `[user]`、SSH `signingkey`、`[credential]`、`includeIf` |
| Zsh | `~/.zshrc.local` | 镜像源、公司项目脚本、抓包/代理函数 |
| Nushell | `<nushell-config-dir>/autoload/99-local.nu` | API/GitLab token、内网 registry、本机 Docker/项目函数 |
