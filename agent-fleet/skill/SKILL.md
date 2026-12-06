---
name: agent-fleet
description: 用本机 fleet / fleet-go 把编码、只读复核、调研、文案翻译、结构化判断、图片视频生成等任务派给后台执行者（Codex GPT 的 Terra/Sol、Gemini Neon/agy、Claude、Grok、JEV），并覆盖 brief 写法、巡检换班、主会话交班、验收复核、派单复盘和 fleet 产物清理。用户点名 agent-fleet 或 fleet、说“让 Codex/GPT/Gemini/Grok 做某事”、要便宜模型或多模型并行、提到 Nano Banana/nanobanana/香蕉或 Kollab 图片视频音频能力、需要按调遣令和项目场景派单、处理在跑的后台任务，或说“清理一下”“清理 N 天/一周之前的日志/报告/截图”时使用。当前模型直接就能完成、无需派单的任务不触发；用户明确要直接操作 Codex CLI 原生命令（自选 sandbox、codex review、apply、resume）时用 codex；普通配图也可用 imagegen。
allowed-tools: Bash(fleet-go context*)
---

# agent-fleet

派单是许愿：先搞清用户要的终局，提炼成几条能实测的目标，交给合适的后台执行者自己找路径，按实测和风险验收。全局原则见[派单纪律](references/dispatch-discipline.md#全局原则)（**派单工具不设拦截，问题在执行中就地修**；往前推进，出问题就地修继续走；不加监控、自动回退、自动暂停、层层门槛）。

## 上下文

!`fleet-go context`

若看到命令原文，手动运行 `fleet-go context`。优先级：用户当场指令 > 调遣令 > 项目层 > 全局层 > 源码默认；全局红线见 `AGENTS.md §4.1`。

## 派单与验收

1. **提炼目标**：理解意图用当前对话或 Neon；写 brief 和拆解用 Neon、Carbon（`agy`）或 Claude 子代理（`--stage brief`，不派 GPT）。按[许愿提炼](references/wish-distillation.md)写成 3–6 条可实测的终局目标，小而机械的纯发布单用 `--no-ambition` 跳过。
2. **选人写 brief**：分工与顺位唯一真源在 `~/.agent-fleet/README.md`（参数速查见[执行者与选人](references/executors.md)），按调遣令看实时可用性，按动作选 `--auth`。正文按[派单纪律](references/dispatch-discipline.md)写一页大白话，`fleet-go new` 自动拼入执行共识、授权块、许愿块与「开工前先看」指针；**派单工具不设拦截**（密钥字面量自动脱敏为 `[REDACTED]` 并提示，`--auth` 只决定写入授权块的内容，调遣令仅影响自动选人与提示）。
3. **预览并启动**：先 `fleet-go new ... --dry-run` 核对模型、路径与授权，确认后去掉 `--dry-run` 启动。每条后台工具调用只放一条启动命令（`run_in_background:true`，不加 `&`/`nohup`），拿到 `runId` 后按[巡检与换班](references/patrol-and-handoff.md)挂会话巡检；收到 `challenge` 异议在线 ≤10 分钟内用 `fleet say <runId> ... --ask <id>` 裁定。
4. **验收与收尾**：主会话验收，出问题就地修，往前推进。报告写自然中文，runtime 只读「## 结论」首行开头词（完成 / 部分完成 / 受阻 / 需裁定；复核写可放行 / 不可放行，见 [report-guide](templates/blocks/report-guide.md)）。验收先看终态与产物实测（没达目标但数字属实、原因清楚即合格）；独立复核按 `AGENTS.md §4.3` 分档，用 `fleet-go new <名> --for <原单名>` 自动选人（一律新会话，用 Neon、Carbon 或与编码同档的中档 GPT：Terra `xhigh` / Sol `high`，不用贵模型，最多一轮）；未完成续做用 `fleet-go amend <名> "<完整最新口径>" --say`，已出最终报告返修用 `--rework-of <原单名>` 开新单。合回推送后再删本单 worktree 和分支，清理 `/tmp` 与进程；有复发问题按[记忆规范](references/memory.md)原地修机制或规则。

## 路由入口

完整分工唯一真源见 `~/.agent-fleet/README.md`，常用 CLI 参数：

| 任务 | 参数 |
|---|---|
| 编码与修复 | `--to gpt`（默认 Terra `xhigh`，复杂重要 `--sol` `high`；fast 默认关）或 `--to gemini --model kollab-gateway-neon` |
| 独立复核 | `fleet-go new <名> --for <原单名>`（新会话，用 Neon、Carbon 或中档 GPT Terra `xhigh`/Sol `high`，不用贵模型，最多一轮） |
| 理解意图 / 写 brief 拆解 | 理解意图：当前对话或 Neon；写 brief/拆解：Neon、Carbon（`agy`）或 Claude 子代理（`--stage brief`，不派 GPT） |
| 决策方案 / UI | 决策：Neon、Carbon 或再加 Fable/Opus（不用 GPT）；UI：Neon 再 Sonnet（画布由 Haiku 子代理上传） |
| 文案、Skill 与规则 | `--to gemini`（`agy`，没额度走 Kollab 网关 `kollab-gateway-neon`；文案和翻译不用 Carbon；批量 `--bulk`） |
| 15 分钟巡检 | `fleet-go new <名> --scene snapshot-patrol`（派 Neon，不派 GPT） |
| 视频、图片、社媒调研 | `--to grok`（媒体加 `--make image|video`） |
| 结构化判断 / OpenAI API | `--to jev`（`fleet judge`）/ `--to openai`（仅用户点名用） |

## 快速派单

```sh
printf '%s\n' "## 入口" "仓库: $PWD" "## 许愿目标" "1. 新人只读 README，5 分钟内跑通第一条命令；先实测现在要多久、卡在哪" "## 做到什么算完成" "1. 报告给出实测前后用时与卡点清单" \
  | fleet-go new inspect-docs --to gpt --auth review --goal "核对文档入口" --action 只读 --body - --dry-run
```

## 监督、插话与清理

- **巡检与评审团**：有在途单必挂 15 分钟巡检并派 `--scene snapshot-patrol`；难单久拖或反复返工时主线程按[评审团](references/review-panel.md)派只读评委做减法。
- **插话与清理**：在途用 `fleet say <runId> "..."` 或 `fleet-go amend <名> "<完整口径>" --say`；普通清理直接跑 `fleet-go clean --older-than 7d`（证据与备份按[操作细则](references/operations.md#清理)单独确认）。
- **GCP 工作区（实验）**：`FLEET_GCP_WORKSPACE_EXPERIMENTAL=1` + `--workspace gcp`（不静默回退本机，不用于生产发布，详见 `agent-fleet/gcpx.example.json`）。

## 参考目录

- [派单纪律](references/dispatch-discipline.md) · [许愿提炼](references/wish-distillation.md) · [执行者与选人](references/executors.md) · [CLI 参考](references/fleet-go.md)
- [巡检与换班](references/patrol-and-handoff.md) · [评审团](references/review-panel.md) · [换手顺位](references/fallback-chains.md) · [操作细则](references/operations.md)
- [记忆规范](references/memory.md) · [账本](references/ledger.md) · [Codex](references/codex-coding.md) · [Grok CLI](references/grok-cli.md) · [OpenAI API](references/openai-bridge.md) · [文案规范](references/copy-voice.md) · [多模态](references/media.md) · [JEV](references/judge.md)
