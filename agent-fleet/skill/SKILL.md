---
name: agent-fleet
description: 用fleet/fleet-go向后台Codex/GPT/Gemini/Grok/Claude/JEV派单、巡检验收与清理。触发：agent-fleet、让GPT/Gemini/Grok做、并行、香蕉/图视频、调遣令、清理日志。
allowed-tools: Bash(fleet-go context*)
---

# agent-fleet

**所有文字的第一基准是自明性**，见 `~/.agents/AGENTS.md`「置顶：自明性」。派单、巡检、报告和本 Skill 的文字，都要让没参与的人一读就知道要解决什么、结论是什么、谁来做下一步。

派单说明（brief）先写清用户想要的结果和验收方法。执行者自己选路径，主会话按实测结果和风险验收。全局原则见[派单纪律](references/dispatch-discipline.md#全局原则)（**派单工具不设拦截，问题在执行中就地修**；往前推进，出问题就地修继续走；不加监控、自动回退、自动暂停、层层门槛）。

## 上下文

!`fleet-go context`

若看到命令原文，手动运行 `fleet-go context`。优先级：用户当场指令 > 调遣令 > 项目层 > 全局层 > 源码默认；全局红线见 `AGENTS.md §4.1`。

## 派单与验收

1. **提炼目标**：理解意图、写 brief 和拆解按 `~/.agent-fleet/README.md` 分工（默认 `agy` 优先，没额度落到 Apily Neon；`--stage brief` 自动选人，不派 GPT）。
   按[许愿提炼](references/wish-distillation.md)写成 3–6 条可实测的终局目标，小而机械的纯发布单用 `--no-ambition` 跳过。
2. **选人写 brief**：分工与顺位唯一真源在 `~/.agent-fleet/README.md`（参数速查见[执行者与选人](references/executors.md)），按调遣令看实时可用性，按动作选 `--auth`。
   正文按[派单纪律](references/dispatch-discipline.md)写一页大白话，`fleet-go new` 自动拼入执行共识、授权块、许愿块与「开工前先看」指针。
   **派单工具不设拦截**（密钥字面量自动脱敏为 `[REDACTED]` 并提示，`--auth` 只决定写入授权块的内容，调遣令仅影响自动选人、提示与[排队改道](references/fallback-chains.md#排队单自动改道)）。
3. **预览并启动**：先 `fleet-go new ... --dry-run` 核对模型、路径与授权，确认后去掉 `--dry-run` 启动（就绪即返回加 `--no-wait`，detach/轮询细则见[操作细则](references/operations.md#启动与接续)）。
   每条后台工具调用只放一条启动命令（`run_in_background:true`，不加 `&`/`nohup`），拿到运行编号（`runId`） 后按[巡检与换班](references/patrol-and-handoff.md)挂会话巡检。
   收到 `challenge` 异议在线 ≤10 分钟内用 `fleet say <runId> ... --ask <id>` 裁定。
4. **验收与收尾**：主会话向用户汇报时，先用大白话说结果、影响和待决定的事。单名和变更请求（PR）编号前写清任务或改动。
   运行时只读「## 结论」首行开头词（完成 / 部分完成 / 受阻 / 需裁定；复核写可放行 / 不可放行，见[报告写法](templates/blocks/report-guide.md)）。
   逐条核对目标和实测结果，未达标就换方法续派。独立复核按 `AGENTS.md §4.3` 分档，用 `fleet-go new <名> --for <原单名>` 自动选人（一律新会话，agy 优先，没额度落到 Apily Neon `--xhigh`，不用贵模型，最多一轮）。
   未完成续做用 `fleet-go amend <名> "<完整最新口径>" --say`，已出最终报告返修用 `--rework-of <原单名>` 开新单。
   合回推送后再删本单工作树和分支，清理本单的临时文件与进程。有复发问题按[记忆规范](references/memory.md)原地修机制或规则。

## 路由入口

完整分工与顺位唯一真源见 `~/.agent-fleet/README.md`，常用 CLI 参数速查（不点名省略 `--to` 默认按 agy 优先、没额度落到 `apily-neon --xhigh` 自动选，不再自动选 Codex/GPT）：

| 任务 | 参数 |
|---|---|
| 默认任务（编码 / 修复 / 文案 / 决策 / 调研） | 省略 `--to` 或 `--to gemini`（agy 优先，默认并发 20，20 分钟无输出空闲超时；没额度自动落到 `--model apily-neon --xhigh`；批量 `--bulk`） |
| 需要 Claude 模型（Sonnet / Opus） | 走 `agy` 的 Claude：`--to gemini --model agy-sonnet`（`claude-sonnet-5-5-high`）或 `--model agy-opus`（`claude-opus-5-5-high`），也可省略 `--to` 或直填原生名（`-low`/`-medium`/`-high`） |
| 独立复核 | `fleet-go new <名> --for <原单名>`（省 `--to` 自动选新会话：agy → Apily Neon `--xhigh`） |
| 写 brief / 拆解 | `fleet-go new <名> --stage brief`（省 `--to` 自动选：agy → Apily Neon `--xhigh`） |
| 15 分钟巡检 | `fleet-go new <名> --scene snapshot-patrol`（省 `--to` 自动选：agy → Apily Neon `--xhigh`） |
| 视频、图片、社媒调研 | `--to grok`（媒体加 `--make image|video`） |
| 结构化判断 / 显式点名通道 | `--to jev`（`fleet judge`）/ `--to gpt`、`--to openai`、`--to claude`（仅显式点名用） |

## 快速派单

```sh
printf '%s\n' "## 入口" "仓库: $PWD" "## 许愿目标" "1. 新人只读 README，5 分钟内跑通第一条命令；先实测现在要多久、卡在哪" "## 做到什么算完成" "1. 报告给出实测前后用时与卡点清单" \
  | fleet-go new inspect-docs --auth review --goal "核对文档入口" --action 只读 --body - --dry-run
```

## 监督、插话与清理

- **巡检与评审团**：有在途单必挂 15 分钟巡检并派 `--scene snapshot-patrol`；难单久拖或反复返工时主线程按[评审团](references/review-panel.md)派只读评委做减法。
- **插话、归档与清理**：在途用 `fleet say <runId> "..."` 或 `fleet-go amend <名> "<完整口径>" --say`。
  旧运行记录和延迟信件自动归档到 `~/.agent-fleet/runs-archive-YYYY-MM-DD/`（还原与版本基线见[操作细则](references/operations.md#归档与防再堆积)）。
  普通清理直接跑 `fleet-go clean --older-than 7d`（证据与备份按[操作细则](references/operations.md#清理)单独确认）。
- **GCP 工作区（实验）**：`FLEET_GCP_WORKSPACE_EXPERIMENTAL=1` + `--workspace gcp`（不静默回退本机，不用于生产发布，详见 `agent-fleet/gcpx.example.json`）。

## 参考目录

- [派单纪律](references/dispatch-discipline.md) · [许愿提炼](references/wish-distillation.md) · [执行者与选人](references/executors.md) · [CLI 参考](references/fleet-go.md)
- [巡检与换班](references/patrol-and-handoff.md) · [评审团](references/review-panel.md) · [换手顺位](references/fallback-chains.md) · [操作细则](references/operations.md)
- [记忆规范](references/memory.md) · [账本](references/ledger.md) · [Codex](references/codex-coding.md) · [Grok CLI](references/grok-cli.md)
- [OpenAI API](references/openai-bridge.md) · [文案规范](references/copy-voice.md) · [多模态](references/media.md) · [结构化判断（JEV）](references/judge.md)
- [在 Mini 上用 Colab 申请 GPU、取回结果并释放](references/colab-gpu.md)
- [告警自动分诊与认领约定（next-space/alerts）](references/alerts-triage.md)
