---
name: agent-fleet
description: 用本机 fleet / fleet-go 把编码、只读复核、调研、文案翻译、结构化判断、图片视频生成等任务派给后台执行者（Codex GPT 的 Terra/Sol、Gemini Neon/agy、Claude、Grok、JEV），并覆盖 brief 写法、巡检换班、主会话交班、验收复核、派单复盘和 fleet 产物清理。用户点名 agent-fleet 或 fleet、说“让 Codex/GPT/Gemini/Grok 做某事”、要便宜模型或多模型并行、提到 Nano Banana/nanobanana/香蕉或 Kollab 图片视频音频能力、需要按调遣令和项目场景派单、处理在跑的后台任务，或说“清理一下”“清理 N 天/一周之前的日志/报告/截图”时使用。当前模型直接就能完成、无需派单的任务不触发；用户明确要直接操作 Codex CLI 原生命令（自选 sandbox、codex review、apply、resume）时用 codex；普通配图也可用 imagegen。
allowed-tools: Bash(fleet-go context*)
---

# agent-fleet

派单是许愿：先读懂用户真正要的终局，把它提炼成几条能实测的目标，交给合适的后台执行者自己找路径，再按实测结果与风险验收。执行者是同事，不是照清单改代码的编辑器。全局原则见[派单纪律](references/dispatch-discipline.md#全局原则)（往前推进，出问题就地修继续走；不加监控、自动回退、自动暂停、层层门槛）。许愿式的出处和精神见[许愿提炼](references/wish-distillation.md#出处100x-编程)。

## 上下文

!`fleet-go context`

如果看到的是命令原文，手动运行 `fleet-go context`。优先级：用户当场指令 > 调遣令 > 项目层 > 全局层 > 源码默认；全局红线见 `AGENTS.md §4.1`。

## 派单流程

1. **理解意图与写 brief**：用户说的常是手段，先弄清这件事为谁做、最后要得到什么。理解意图用 Neon；写 brief 和拆解由派单主会话优先自己做（最懂上下文），需要外援再用 Neon（`fleet-go new <名> --stage brief`），不派 GPT。
2. **许愿提炼**：按[许愿提炼](references/wish-distillation.md)把意图抽象成 3–6 条许愿指令（终局、量法、基线要求，不写死步骤）。纯机械或单步发布的小单用 `--no-ambition` 跳过。
3. **选通道、档位与授权**：分工与顺位唯一定义在[执行者与选人](references/executors.md)（与 `~/.agent-fleet/README.md` 同步），临时可用性看调遣令，按实际动作选 `--auth`。
4. **写 brief**：按[派单纪律](references/dispatch-discipline.md)写一页人话。`fleet-go new` 自动附加执行共识（[executor-guide](templates/blocks/executor-guide.md)）、授权块、[许愿块](templates/blocks/ambition.md)与「开工前先看」指针。
5. **预览并派发**：先跑 `fleet-go new ... --dry-run` 核对模型、路径、授权与样板占比；通过后去掉 `--dry-run` 启动。一次后台工具调用只放一条启动命令（工具 `run_in_background:true`，不加 `&`/`nohup`），拿到 `runId` 后按[巡检与换班](references/patrol-and-handoff.md)挂会话巡检。
6. **在途响应**：收到 `challenge` 异议信号最高优响应（在线 ≤10 分钟内用 `fleet say <runId> ... --ask <id>` 裁定）。
7. **验收与收尾**：见下节。

## 验收与收尾

报告是自然中文，runtime 只读「## 结论」第一行的开头词（完成 / 部分完成 / 受阻 / 需裁定；复核写可放行 / 不可放行），唯一写法见 [report-guide](templates/blocks/report-guide.md)；旧单的 `V1｜…` 与 `LEDGER:` 仍兼容，新单不要再写。

- 判定依据：先看运行终态与 `yield` 状态（`handoff` / `park` / `blocked`），再看结论首行与实际产物、提交和回读结果。
- 许愿目标看实测：报告要有基线、交付后的数字和量法；没达到目标但数字属实、原因清楚属合格交付。
- 独立复核：按 `AGENTS.md §4.3` 分档，用 `fleet-go new <复审单名> --for <原单名>` 省略 `--to` 自动选人（一律新会话，优先 Neon，其次中档 GPT Terra/Sol，不用 Fable/Astra/Opus；规则见[选复审者](references/executors.md#选复审者)与[独立复核](references/dispatch-discipline.md#独立复核)）。已出最终报告的单返修用 `--rework-of <原单名>` 开全新 brief 新单。
- 续做与拒做：未完成且在授权内可推进时用 `fleet-go amend <名> "<完整的最新口径>" --say`；拒做或空转按[派单纪律](references/dispatch-discipline.md#常见授权与边界写法)处理（关旧会话开全新会话重派，GPT 先提思考档位再升 Terra→Sol）。
- 合回并推送后再删本单 worktree 和本地分支，清理临时目录与进程；未合回则保留并在报告「收尾」写明释放条件。
- 发生返工或拦截时按[派单复盘](references/dispatch-discipline.md#派单复盘)与[记忆规范](references/memory.md)按需更新规则（无变化不写）。

## 路由入口

完整分工与顺位见[执行者与选人](references/executors.md)和 `~/.agent-fleet/README.md`，临时可用性见调遣令。常用 CLI 参数：

| 任务 | 参数 |
|---|---|
| 编码与修复 | `--to gpt`（默认 Terra `xhigh`，复杂重要 `--sol` `high`；fast 默认关闭，Luna 停派） |
| 独立复核 | `fleet-go new <复审单名> --for <原单名>`（省略 `--to` 自动选 Neon → 中档 GPT，强制只读新会话） |
| 理解意图 / 决策方案 / UI | `--to gemini --model kollab-gateway-neon`（决策可加 Fable/Opus，不让 GPT 做决策；UI 次选 Sonnet） |
| 文案、翻译、Skill 与规则改动 | `--to gemini`（默认 `agy`，`agy` 无额度自动走 `kollab-gateway-neon`；批量 `--bulk`） |
| 巡检（快照巡检） | `fleet-go new <名> --scene snapshot-patrol`（省略 `--to` 自动选 Neon / agy / Claude Sonnet，不派 GPT） |
| UI 次选 / 决策辅助 / 画布上传 | `--to claude --tier sonnet` / `opus` / `fable`（画布画完由 Haiku 子代理上传） |
| 视频、图片、社媒调研 | `--to grok`（媒体加 `--make image|video`） |
| 结构化判断 / OpenAI API | `--to jev`（`fleet judge`）/ `--to openai`（仅用户点名用） |

## 快速派单

```sh
printf '%s\n' "## 入口" "仓库: $PWD" "## 许愿目标" "1. 新人只读 README，5 分钟内跑通第一条命令；先实测现在要多久、卡在哪" "## 做到什么算完成" "1. 报告给出实测前后用时与卡点清单" \
  | fleet-go new inspect-docs --to gpt --auth review --goal "核对文档入口" --action 只读 --body - --dry-run
```

确认预览后去掉 `--dry-run`。更多参数（`--skill`、`--worktree`、`--scene`、`amend`）见 [CLI 参考](references/fleet-go.md)。

## 监督、插话与清理

- **巡检与异议**：有在途单必须挂会话巡检，每轮派快照巡检单（`fleet-go new <名> --scene snapshot-patrol`，自动选 Neon / agy / Claude，不派 GPT）；详见 [巡检与换班](references/patrol-and-handoff.md)。
- **评审团**：难单久拖或反复返工命中触发条件时，主线程按 [评审团](references/review-panel.md) 派多视角只读评委（`--scene review-panel`）做减法，汇总后用 `fleet say` / `fleet-go amend` 下发裁定。
- **插话与修订**：在途任务用 `fleet say <runId> "..."`；同时更新 brief 用 `fleet-go amend <名> "<补充>" --say`（旧版本自动归档到 `.brief.history.md`）。Codex 优先同轮 steer，Grok 经 session 续跑，Claude 与 `agy` 经 inbox 投递。
- **清理**：普通历史清理默认 7 天，`fleet-go clean --older-than 7d`；证据与备份按 [操作细则](references/operations.md#清理) 单独核实。
- **GCP 工作区（实验）**：配置 `.gcpx.json` 并用 `gcpx ws new/run/rm` 管理远端重活工作区；实验开关 `FLEET_GCP_WORKSPACE_EXPERIMENTAL=1` + `--workspace gcp`，失败不静默回退本机，不用于生产发布。详见源码仓 `agent-fleet/gcpx.example.json` 与 [CLI 参考](references/fleet-go.md)。

## 参考目录

- [许愿提炼](references/wish-distillation.md) · 从意图推出许愿指令的想法、四类推导示例、没见过的任务怎么办、尺度与诚实。
- [派单纪律](references/dispatch-discipline.md) · 全局原则、五段式 brief、止损闸门、质疑机制、拒做、独立复核与派单复盘。
- [fleet-go](references/fleet-go.md) · 参数、上下文指针（`--skill` / `context-map.json`）、场景、工作树与改派。
- [巡检与换班](references/patrol-and-handoff.md) · 巡检、park、无进展监督、长单安全换会话与交班。
- [评审团](references/review-panel.md) · 难单/久拖/反复返工时的多视角减法评审、触发条件与裁定模板。
- [记忆规范](references/memory.md) · 规则去重、归属与整理触发点。
- [执行者与选人](references/executors.md) · 分工唯一真源、能力表、选执行者与选复审者的顺位。
- [换手顺位](references/fallback-chains.md) · 执行者不可用或需要应用内工具时怎么换手。
- [操作细则](references/operations.md) · 后台启动、清理、插话和网页通道。
- [账本](references/ledger.md) · 记分、复核配对与自然结论解析。
- [Codex](references/codex-coding.md) · [Grok CLI](references/grok-cli.md) · [OpenAI API](references/openai-bridge.md) · [文案规范](references/copy-voice.md) · [多模态](references/media.md) · [JEV](references/judge.md)

`copy` 和 `bulk` 走 `agy` 订阅 CLI（`FLEET_AGY_BIN`/`FLEET_AGY_MODEL`/`FLEET_AGY_MAX_PARALLEL` 可选）；`agy` 无额度时 `--to gemini` 自动走 `kollab-gateway-neon`。
