---
name: context-budget
description: 上下文与成本预算：用户问模型消耗、费用、token 用量、预算超支，或说会话太长、要写 handoff、要审计用量时使用。给出 prompt 红线、会话生命周期、子 agent 上下文与只读核查聚合的阈值，并附跨宿主（Pi/Claude/Codex/Agy/DSH）用量审计与交接脚本。
---

# context-budget

agent 账单的主导项是被反复重读的上下文，不是输出。优化点在上下文体积与会话生命周期，不在单价谈判。

## 三条不变量与阈值

1. **prompt 软拐点 200K（可配置）**：200K 是针对主流 API 长上下文阶梯涨价与注意力退化（Context Rot）设的一次性外化 handoff 软提醒，而非替代宿主底层自动压缩；可通过环境变量 `KITTO_CONTEXT_REDLINE_TOKENS`（正整数，默认 `200000`）按模型或计费档位调整阈值。
2. **会话有生命周期**：约 100 次请求或 prompt 到 100K 时收口，写 handoff 换新会话；末/首 prompt 比 >5x 或输出/输入低于 1:150 时拆会话或压缩。
3. **子 agent 用干净上下文**：传任务合同、固定 revision、必要文件与证据摘要，不转发整段对话。只读核查先用 `rg`/`codegraph`/脚本聚合成一份材料再读。
4. **先确认压缩在跑**：缓存命中率高（95%+）说明配置正常，问题在绝对量；若只有工具结果剪枝或 prompt p90 > 300K，说明自动压缩阈值过高（1M 窗口默认 `0.8` 约 840K 才触发，应降有效预算到 150–200K）。

## 跨宿主用量审计

`host-usage.ts` 只读汇总 `pi`、`claude`、`codex`、`agy`、`dsh` 本地会话日志（`actual` / `allocated` / `estimated` 美元成本，未定价模型单独列出，DSH 需 `zstd`）：

```sh
~/.agents/bin/kitto-node ~/.agents/skills/context-budget/scripts/host-usage.ts --days 7
~/.agents/bin/kitto-node ~/.agents/skills/context-budget/scripts/host-usage.ts --hosts dsh --project ~/workspace --json
~/.agents/bin/kitto-node ~/.agents/skills/context-budget/scripts/host-usage.ts --days 7 --memory-stats
~/.agents/bin/kitto-node ~/.agents/skills/context-budget/scripts/host-usage.ts --days 30 --skill-stats
```

用 `--price MODEL=in,cache,out[,write]` 补价；加 `--memory-stats` 按宿主统计 `hindsight.ts` / `mem-log.ts` 记忆检索调用与占比（`--json` 附加 `memoryStats`）；加 `--skill-stats`（可选 `--skills-dir DIR`）只读审计已部署 skill 的真实加载频次、命中率与可回收 `description` 字节数（`--json` 附加 `skillStats`，默认不传时输出结构不变）；订阅制按等效 API 价值读。详见 `host-usage.ts --help`。

## Handoff 交接

用脚本生成含真实分支、HEAD 和工作树状态的交接文件：

```sh
~/.agents/bin/kitto-node ~/.agents/skills/context-budget/scripts/handoff.ts \
  --dir <repo> --ticket <id> --goal "<目标>" --verify "<命令>" --vault
```

- `--vault`（默认推荐，可选 `--vault-dir`）：原子写入 `<vault>/projects/<project-key>/handoffs/<工单或分支>.md`，供后续 `hindsight.ts recall` 索引发现；自定义路径用 `--out <路径>`（与 `--vault` 互斥）。
- 溯源元数据（可选）：`--session-id <id>` 与 `--log-ref <ref>`（如 `turns-2026-12.tsv#seq1420`）会在第 1 节记录 `Provenance:` 行并在 `--json` 中输出 `provenance` 字段，便于后续回查本机日志。
- 写前凭证门禁：写入 `--vault` 或 `--out` 前会扫描渲染内容中的高置信度明文密钥（API key、GitHub/Slack/AWS token、JWT、PEM 私钥与带 userinfo 的 URL）；命中时以退出码 `2` 拒绝落盘，须改用 `${VAR}` 占位符。
- 续作前核验漂移：`handoff.ts --dir <repo> --check <交接文件路径>`（返回 `unchanged` / `ahead` / `diverged` / `branch_changed`）。
- 交接须包含三段：**1. 可核对的状态**（时间/分支/HEAD/工作树/已完成项与验证输出/未决风险）、**2. 从这里开始**（首动作/`inScope`/验收标准/待定决策）、**3. 别踩**（已知坑与禁止动作），标准是新会话只读此文件即可开工。
