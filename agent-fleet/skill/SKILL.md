---
name: agent-fleet
description: 用fleet/fleet-go向后台Codex/GPT/Gemini/Grok/Claude/JEV派单、巡检验收与清理。触发：agent-fleet、让GPT/Gemini/Grok做、并行、香蕉/图视频、调遣令、清理日志。
allowed-tools: Bash(fleet-go context*)
---

# agent-fleet

**第一基准是自明性**（`~/.agents/AGENTS.md`「置顶：自明性」）：派单、巡检、报告和本 Skill 的文字，没参与的人一读即懂目标、结论与下一步。

读到本 Skill 不等于可直接派单：每张单派发前必走四步并写入 brief；执行者自选路径，主会话按实测与风险验收。全局原则见[派单纪律](references/dispatch-discipline.md#全局原则)：**派单工具不设拦截，问题在执行中就地修**（密钥字面量自动脱敏为 `[REDACTED]`，`--auth` 只决定授权块，调遣令只影响自动选人、提示与[排队改道](references/fallback-chains.md#排队单自动改道)）；不加监控、自动回退、自动暂停或层层门槛。

## 上下文

!`fleet-go context`

若看到命令原文，手动跑 `fleet-go context`。优先级：用户当场指令 > 调遣令 > 项目层 > 全局层 > 源码默认；全局红线见 `AGENTS.md §4.1`。

## 派单与验收

1. **先走四步再派单（必走，无豁免）**：派单方自己走完并写入 brief 四段——**需求分析**（受益人与真实回报）、**拆解**（链路与瓶颈）、**抽象**（根因）、**许愿目标**（投入、效果、体验、功能不变，回报 10–100 倍，默认 100 倍，用户给了数字照用；每条带倍数、量法与基线），详见[许愿提炼](references/wish-distillation.md)。由当前对话、`agy`/Apily Neon 或 Claude 子代理完成（`--stage brief` 自动选人，不派 GPT）。`fleet-go new` 缺四段打一行提示并在台账记「前置流程：缺」，不拦截。
2. **选人写 brief**：分工唯一真源见 `~/.agent-fleet/README.md`「派单分工」（速查见下表与[执行者与选人](references/executors.md)），看调遣令查可用性，按动作选 `--auth`。正文按[派单纪律](references/dispatch-discipline.md)写一页大白话；`fleet-go new` 自动拼入执行共识、授权块、许愿块与「开工前先看」指针，不能替代派单方自己的四步分析。
3. **预览并启动**：先 `fleet-go new ... --dry-run` 核对顶部四步清单、模型、路径与授权，再去掉 `--dry-run` 启动（就绪即返回加 `--no-wait`，见[操作细则](references/operations.md#启动与接续)）。每条后台调用只放一条命令（`run_in_background:true`，不加 `&`/`nohup`），拿 `runId` 后按[巡检与换班](references/patrol-and-handoff.md)挂巡检；`challenge` 异议在线 ≤10 分钟内用 `fleet say <runId> ... --ask <id>` 裁定。
4. **验收与收尾**：向用户汇报先说结果、影响和待定项；单名与 PR 号前写清任务或改动。运行时只读「## 结论」首行判定词（完成 / 部分完成 / 受阻 / 需裁定；复核写可放行 / 不可放行，见[报告写法](templates/blocks/report-guide.md)）。逐条核实测前后数字，未达标换路续派。
   - **独立复核**：按 `AGENTS.md §4.3` 分档与 README「派单分工」新开会话（命令见下表），不用 Fable/Opus，最多一轮。
   - **续做、返修与清理**：未完成用 `fleet-go amend <名> "<完整口径>" --say`，已结案用 `--rework-of <原单名>` 开新单。合回推送后删工作树和分支，清临时文件与进程；复发问题按[记忆规范](references/memory.md)原地修机制或规则。

## 路由入口

唯一真源见 `~/.agent-fleet/README.md`「派单分工」。常用速查（省 `--to` 自动按 `agy → apily-neon --xhigh` 选人，不自动选 Codex）：

| 任务 | 推荐参数 |
|---|---|
| 编码 / 修复 / 文案 / 调研 / skill 与规则（主力） | `--to gemini --model apily-neon --xhigh`（省 `--to` 优先 `agy`，并发 20、20 分钟无输出超时，无额度落 `apily-neon --xhigh`；批量 `--bulk`） |
| 独立复核（新会话） | 优先 Codex：`fleet-go new <名> --for <原单名> --to gpt --auth review --action 只读`；无额度用 Claude 子代理或 Neon |
| 复盘 / 方向判断 | `--to gpt`（Codex 省着用，不派编程） |
| 需要 Claude（Sonnet / Opus） | 后台走 `agy`：`--to gemini --model agy-sonnet` / `--model agy-opus`；UI 设计与实现交 MacBook Claude Sonnet 子代理 |
| 写 brief / 拆解 · 15 分钟巡检 | `fleet-go new <名> --stage brief` · `fleet-go new <名> --scene snapshot-patrol` |
| 图片 / 视频 / 社媒调研 | `--to grok`（媒体加 `--make image|video`） |
| 结构化判断 / 点名 API | `--to jev`（`fleet judge`）/ `--to openai`、`--to claude`（仅显式点名） |

## 快速派单

```sh
printf '%s\n' "## 需求分析" "受益人：新人；回报：看文档一次跑通" "## 拆解" "找入口→配环境→跑首条命令" "## 抽象" "根因：文档与脚本脱节" "## 许愿目标" "1. 首次跑通耗时降到 1/100（先测基线，目标 ≤3 分钟）" "## 入口" "仓库: $PWD" "## 做到什么算完成" "1. 报前后用时与卡点" \
  | fleet-go new inspect-docs --auth review --goal "核对文档入口" --action 只读 --body - --dry-run
```

## 监督、插话与清理

- **巡检与评审团**：有在途单必挂 15 分钟巡检并派 `--scene snapshot-patrol`；难单久拖或反复返工按[评审团](references/review-panel.md)派只读评委做减法。
- **插话、归档与清理**：在途用 `fleet say <runId> "..."` 或 `fleet-go amend <名> "<完整口径>" --say`。旧记录自动归档到 `~/.agent-fleet/runs-archive-YYYY-MM-DD/`（见[操作细则](references/operations.md#归档与防再堆积)）。普通清理跑 `fleet-go clean --older-than 7d`（证据与备份见[清理](references/operations.md#清理)）。
- **GCP 工作区（实验）**：`FLEET_GCP_WORKSPACE_EXPERIMENTAL=1` + `--workspace gcp`（不回退本机，不用于生产发布，见 `agent-fleet/gcpx.example.json`）。

## 参考目录

- [派单纪律](references/dispatch-discipline.md) · [许愿提炼](references/wish-distillation.md) · [执行者与选人](references/executors.md) · [CLI 参考](references/fleet-go.md)
- [巡检与换班](references/patrol-and-handoff.md) · [评审团](references/review-panel.md) · [换手顺位](references/fallback-chains.md) · [操作细则](references/operations.md)
- [记忆规范](references/memory.md) · [账本](references/ledger.md) · [Codex](references/codex-coding.md) · [Grok CLI](references/grok-cli.md)
- [OpenAI API](references/openai-bridge.md) · [文案规范](references/copy-voice.md) · [多模态](references/media.md) · [结构化判断（JEV）](references/judge.md)
- [在 Mini 上用 Colab 申请 GPU、取回结果并释放](references/colab-gpu.md)
- [告警自动分诊与认领约定（next-space/alerts）](references/alerts-triage.md)
