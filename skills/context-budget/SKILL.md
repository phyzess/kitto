---
name: context-budget
description: 上下文与成本预算：用户问模型消耗、费用、token 用量、预算超支，或说会话太长、要写 handoff、要审计用量时使用。给出 prompt 红线、会话生命周期、子 agent 上下文与只读核查聚合的阈值，并附 DSH 与 Pi/Claude/Codex/Agy 用量审计脚本。
---

# context-budget

agent 账单的主导项是**被反复重读的上下文**，不是输出。实测一次 5 天窗口：输入是输出的 347 倍，其中 98% 是缓存读——同一段前缀被读了成百上千遍。优化点在数量和生命周期，不在单价谈判。

## 三条不变量

1. **prompt 红线 200K**。单请求 prompt 越过 200K，Grok 与 OpenAI 的长上下文档把单价翻倍（grok-4.7 从 $2/$0.5/$6 到 $4/$1/$12）。把会话压在线下是省钱的第一杠杆。
2. **会话有生命周期**。同一会话约 100 次请求或 prompt 到 100K 时**收口**：写 handoff，新会话读它继续。前缀随历史线性增长，总成本随轮数近似平方增长，所以续命比新开贵。
3. **子 agent 用干净上下文**。传任务合同、固定 revision、必要文件与证据摘要；整段对话转发会让每个成员各自重读一遍。

## 阈值表

| 信号 | 读法 | 动作 |
| --- | --- | --- |
| 单请求 prompt | > 200K | 进入翻倍档，先收口 |
| 会话请求数 | > 100 | 收口重开 |
| 会话末/首 prompt 比 | > 5x | 历史在累积，拆会话或压缩 |
| 缓存命中率 | < 90% | 前缀被打断：查 system prompt 里的时间戳/动态内容、工具列表是否在变 |
| 输出/输入 | 低于 1:150 | 钱花在重读上，检查会话长度与只读核查方式 |

缓存命中率高（95%+）不是问题，是缓存正常工作；问题永远是**绝对量**。

## 先确认压缩在跑

自动压缩没开、或阈值按窗口比例配得过高时，上面所有阈值都不会触发。DSH 的默认值是 `thresholdRatio: 0.8`——1M 窗口的模型要到 ~840K prompt 才压缩，而 Grok/OpenAI 的翻倍档从 200K 就开始了。

判定：单个会话的请求量很大，但日志里只有 `compaction/prune`（工具结果剪枝）而没有摘要事件，就是没真正压缩过。或者直接看单请求 prompt 的 p90：超过 300K 基本就是压缩没在合适位置触发。

DSH 的触发点 = `min(thresholdRatio × contextWindow, contextWindow − maxTokens − headroomTokens)`。改它走**模型路由**：把 `llm-pi-ai` 里模型的 `contextWindow` 降到有效预算（400K 窗口 + 128K 输出 → ~206K 触发），一行生效、随升级走。改 preset 的 `compaction-basic` 是另一条路，但 Web 不编辑 preset、按行 id 覆盖会整表替换，只剩整份冻结 `plugins` 一个选项，不推荐。参考值见 Kitto 仓库的 [ADR 005：DSH 压缩预算](https://github.com/phyzess/kitto/blob/main/docs/adr/005-dsh-compaction-budget.md)。

## 审计

DSH 的会话日志是唯一事实来源，`assistant/message` 记录里带 `usage`：

```sh
~/.agents/bin/kitto-node ~/.agents/skills/context-budget/scripts/dsh-usage.ts
~/.agents/bin/kitto-node ~/.agents/skills/context-budget/scripts/dsh-usage.ts --days 7 --project /home/projects/oodon
~/.agents/bin/kitto-node ~/.agents/skills/context-budget/scripts/dsh-usage.ts --json > usage.json
```

脚本只读，按模型 / 会话 / 天输出 token 与折算成本，并给出 root/子 agent 扇出比、单请求 prompt 分位数、>200K 请求占比。未知模型显示 `-`，用 `--price provider/model=输入,缓存,输出` 补价（逗号分隔，可选第四到第六项给长上下文档）。价格来自官方页，核实后再说结论；是订阅制时把金额当"等效 API 价值"读。

先看审计状态再引用数字：`COMPLETE`（退出码 `0`）包含无日志或筛选无命中的情况；`PARTIAL`（退出码 `1`）只统计已恢复的用量，即使恢复了零个请求也不是完整报告。诊断统计坏完整行、无法解析的无换行尾行、解压失败和受影响文件数；诊断不输出原始日志或解压器的错误文本。`--json` 在上述两种状态下均输出 JSON，用 `status` 和 `diagnostics` 判断完整性。有候选日志但找不到 `zstd` 时，脚本在 stderr 给出安装提示并以 `2` 退出，不输出摘要。

其他宿主（Pi、Claude Code、Codex、Antigravity `agy`）使用跨宿主本地 JSONL 用量审计脚本 `host-usage.ts`（只读汇总 `actual` / `allocated` / `estimated` 三种口径美元成本，未定价模型单独列出，绝不静默归零）：

```sh
~/.agents/bin/kitto-node ~/.agents/skills/context-budget/scripts/host-usage.ts --days 7
~/.agents/bin/kitto-node ~/.agents/skills/context-budget/scripts/host-usage.ts --hosts pi,codex,agy --project ~/workspace --json
```

## handoff 模板

先运行 `~/.agents/bin/kitto-node ~/.agents/skills/context-budget/scripts/handoff.ts --dir <repo> --ticket <id> --goal "<目标>" --verify "<命令>" --vault`，让分支、HEAD 和工作树事实由脚本填入；新会话接手时可运行 `handoff.ts --dir <repo> --check <交接文件路径>` 核验自交接以来分支与 HEAD 是否发生漂移（`unchanged` / `ahead` / `diverged` / `branch_changed`）。

- 跨宿主默认用 `--vault`（可选 `--vault-dir <dir>`）：原子写入私有记忆库 `<vault>/projects/<project-key>/handoffs/<工单或分支>.md`，供后续会话的 `hindsight.ts recall` 索引发现；`--vault` 与 `--out` 互斥。
- 需要写入自定义位置时改用 `--out <路径>`（如 `$DSH_HOME/handoffs/<工单>-<日期>.md`）。

交接正文模板：

```md
# <项目> 交接：<目标>

**启动指令**：在 <路径> 打开新会话并读本文件。

## 1. 可核对的状态
- 时间、分支、HEAD、工作树是否干净
- 已完成项与验证命令（附结果）
- 未决风险

## 2. 从这里开始
- 第一个具体动作
- inScope 路径、验收标准
- 需要先确认的决策

## 3. 别踩
- 已知坑、禁止动作、不要重复的尝试
```

判定标准：新会话只读这一份文件就能开工，不需要向用户重问背景。

## 按收益排序的动作

1. **压缩阈值**：先让自动压缩在 150–200K 触发。默认按窗口比例配的 0.8 在 1M 窗口上是 840K，等于没压缩。单项通常 −50% 以上。
2. **会话边界**：压缩会丢细节，交付单元（一个工单、一次核查、一个波次）结束就收口换新会话。单项通常 −40~60%。
3. **子 agent 干净上下文**：扇出 5x 时子 agent 常占总量的 70% 以上；砍一半上下文就砍掉三分之一账单。
4. **200K 红线**：把越线请求压到线下，直接消掉翻倍档。
5. **只读核查本地聚合**：先用 `grep`/`codegraph`/脚本收成一份材料，模型只读那份。逐文件 read 的核查会话可以轻易烧掉全月两成。

## 反模式

- 用"加一个审查成员"解决质量问题，结果每个成员都带一份完整上下文。
- 开会话续命几天，最后单请求 500K。
- 只读审计让 agent 逐个文件读，1241 次工具调用换一份结论。
- 看 token 数下结论：DeepSeek 缓存命中 $0.003/M，GPT $0.10/M，同样 1B token 差 30 倍。先换成钱再判断。
- 拿缓存命中率当问题。命中率高说明配置正确，量才是问题。
