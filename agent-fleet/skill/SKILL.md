---
name: agent-fleet
description: 用本机 fleet / fleet-go 把编码、只读复核、调研、文案翻译、结构化判断、图片视频生成等任务派给后台执行者（Codex GPT 的 Sol/Astra、Claude 各档、Gemini、Grok、JEV），并覆盖 brief 写法、巡检换班、主会话交班、验收复核、派单复盘和 fleet 产物清理。用户点名 agent-fleet 或 fleet、说“让 Codex/GPT/Gemini/Grok 做某事”、要便宜模型或多模型并行、提到 Nano Banana/nanobanana/香蕉或 Kollab 图片视频音频能力、需要按调遣令和项目场景派单、处理在跑的后台任务，或说“清理一下”“清理 N 天/一周之前的日志/报告/截图”时使用。当前模型直接就能完成、无需派单的任务不触发；用户明确要直接操作 Codex CLI 原生命令（自选 sandbox、codex review、apply、resume）时用 codex；普通配图也可用 imagegen。
allowed-tools: Bash(fleet-go context*)
---

# agent-fleet

派单是许愿：先读懂用户真正要的终局，把它提炼成几条远超常规、能实测的目标，交给合适的后台执行者自己找路径，再按实测结果与风险验收。执行者是同事，不是照清单改代码的编辑器。

骨架是三段：**前端**（理解意图、许愿提炼、写 brief）交给最会读意图、敢放卫星的模型，**中间**（执行、巡检）用便宜模型，**后端**（复审加指导）用高级模型挤水分、指明怎么改。目标在前端定准，返工在后端一次指明，token 花在这两处最值。许愿式的出处和精神见[许愿提炼](references/wish-distillation.md#出处100x-编程)。

## 上下文

!`fleet-go context`

如果看到的是命令原文，手动运行 `fleet-go context`。优先级：用户当场指令 > 调遣令 > 项目层 > 全局层 > 源码默认；全局红线见 `AGENTS.md §4.1`。

## 派单流程

1. **理解意图**：用户说的常是手段。先弄清这件事为谁做、他最后要得到什么；能查到的自己查，不反问用户。第 1、2、4 步是前端，按 Neon → Fable 取第一个可用的（Neon 走 Kollab 网关 `kollab-gateway-neon`，不可用时自动跳到下一个）（`fleet-go new <名> --stage brief`，自动按顺位选人）；主会话自己正好是取到的那个就直接做，都不可用也由主会话自己做，不派任何 GPT 档。
2. **许愿提炼**：按[许愿提炼](references/wish-distillation.md)头脑风暴，把意图抽象成 3–6 条许愿指令：写终局不写步骤，以 100 倍为参照量级，每条配量法和基线要求。编码、产品、设计、内容、调研、运维都这样做；指令从这一单的意图推出来，不套现成清单。纯机械或单步发布的小单跳过这一步，派发时加 `--no-ambition`。
3. **选通道、档位与授权**：按[执行者与选人](references/executors.md)和调遣令选执行者（中间段默认 Terra，复杂或更重要的用 Sol，Gemini 类走 agy；常用参数见下方路由表），按任务实际动作选 `--auth`。
4. **写 brief**：按[派单纪律](references/dispatch-discipline.md)写一页人话：意图与背景、许愿目标、初步想法（欢迎推翻）、入口与硬边界、做到什么算完成。brief 和回复不写要用户动手的步骤（用户无法动手，规则在 executor-guide）。`fleet-go new` 自动附加执行共识（[executor-guide](templates/blocks/executor-guide.md)）、授权块、[许愿块](templates/blocks/ambition.md)与「开工前先看」指针（项目文档、`--skill`、`context-map.json`）。
5. **预览并派发**：先跑 `fleet-go new ... --dry-run` 体检并核对模型、路径、授权与样板占比；指令冲突（叫停语冲突、续做节堆叠）、缺仓库路径、正文动作行不合法、要推送没写分支、许愿目标没有基线或量法会被直接拦下并给改法。通过后去掉 `--dry-run` 启动。一次后台工具调用只放一条启动命令（工具 `run_in_background:true`，不加 `&`/`nohup`），确认拿到 `runId`，按[巡检与换班](references/patrol-and-handoff.md)挂会话巡检。
6. **在途响应**：收到 `challenge` 异议信号最高优响应（在线 ≤10 分钟内用 `fleet say <runId> ... --ask <id>` 给出采纳 / 调整 / 坚持原案裁定）。
7. **验收与收尾**：见下节。

## 验收与收尾

报告是自然中文，runtime 只读「## 结论」第一行的开头词（完成 / 部分完成 / 受阻 / 需裁定；复核写可放行 / 不可放行），唯一写法见 [report-guide](templates/blocks/report-guide.md)；旧单的 `V1｜…` 与 `LEDGER:` 仍兼容，新单不要再写。

- 判定依据：先看运行终态与 `yield` 状态（`handoff` / `park` / `blocked`），再看结论首行与实际产物、提交和回读结果。
- 许愿目标看实测：报告要有基线、交付后的数字和量法。没达到目标但数字属实、原因清楚，是合格交付，可以接着派下一棒；没有基线、数字对不上产物或换了口径，按未完成处理。
- 按 `AGENTS.md §4.3` 风险分档决定是否另起独立复核：`fleet-go new <复审单名> --for <原单名>` 省略 `--to`，自动按[选复审者](references/executors.md#选复审者)挑一个和 maker 不同的高级模型，并带上原单信息。复审必修每条写「影响 + 发生频率」，罕见情况记录不修；原单已出最终报告的，返修用 `fleet-go new <新名> --rework-of <原单名> --goal "<返修要求>"` 开全新 brief 新单，不续旧会话；同一块被挑两次就简化或砍掉，不再打补丁；删除、保护、生产类返修仍要窄复审；两轮不过自动升级。
- 发现未完成（部分完成、受阻）且在授权内可推进时再续做，新口径用 `fleet-go amend <名> "<完整的最新口径>" --say`（brief 里只保留一节「当前有效口径」）；真缺授权或外部输入按缺口处理，不虚构外部负责人。拒做或空转停手先查原因，GPT 同档两次后直接改派 Neon（`--to gemini --model kollab-gateway-neon`），不用 Claude；细则见[派单纪律](references/dispatch-discipline.md#常见授权与边界写法)。
- 合回并推送后再删本单 worktree 和本地分支，清理临时目录与进程；未合回则保留并在报告「收尾」写明释放条件。
- 发生返工或拦截时按[派单复盘](references/dispatch-discipline.md#派单复盘)与[记忆规范](references/memory.md)按需更新规则（无变化不写）。

## 路由入口

默认分工与禁派约束统一维护在 `~/.agent-fleet/README.md`，临时可用性见调遣令。下表只列常用 CLI 参数：

| 任务 | 参数 |
|---|---|
| 编码、文档、取证、监督 | `--to gpt`（普通执行默认 Terra，复杂后端或重要执行 `--sol`，落地类方案评审 `--astra`。fast 默认关闭。Luna 停派） |
| 独立复核 | `fleet-go new <复审单名> --for <原单名>`，省略 `--to`：按[选复审者](references/executors.md#选复审者)自动选，强制只读 |
| 文案、翻译、编码、调研、规则重构 | `--to gemini`（批量文案 `--bulk`；非文案单在独立 worktree 用 `agy` 执行，按 brief 授权操作） |
| 视觉设计、复杂编码、轻量核对 | `--to claude --tier sonnet` / `opus` / `haiku`（架构判断 `executor-fable`） |
| 视频、图片、社媒调研 | `--to grok`（媒体加 `--make image|video`） |
| 结构化判断 / OpenAI API | `--to jev`（`fleet judge`）/ `--to openai` |

最难、最重要的活走第一梯队（Fable → Neon → Astra），探索、性能、重构类先交 Neon 探索再交 GPT 落地评审；顺位、能力表和复审者配对见[执行者与选人](references/executors.md)。

## 快速派单

```sh
printf '%s\n' "## 入口" "仓库: $PWD" "## 许愿目标" "1. 新人只读 README，5 分钟内跑通第一条命令；先实测现在要多久、卡在哪" "## 做到什么算完成" "1. 报告给出实测前后用时与卡点清单" \
  | fleet-go new inspect-docs --to gpt --auth review --goal "核对文档入口" --action 只读 --body - --dry-run
```

确认预览后去掉 `--dry-run`。更多参数（`--skill`、`--worktree`、`--scene`、`amend`）见 [CLI 参考](references/fleet-go.md)。

## 监督、插话与清理

- **巡检与异议**：有在途单必须挂会话巡检，每轮把实际检查派给便宜档（`fleet-go new <名> --scene snapshot-patrol`，自动选 Gemini（agy）或 Sol），要裁定的才升级；详见 [巡检与换班](references/patrol-and-handoff.md)。
- **评审团**：难单久拖或反复返工命中触发条件时，主线程按 [评审团](references/review-panel.md) 派多视角只读评委（`--scene review-panel`）做减法，汇总后用 `fleet say` / `fleet-go amend` 下发裁定。
- **插话与修订**：在途任务用 `fleet say <runId> "..."`；同时更新 brief 用 `fleet-go amend <名> "<补充>" --say`（旧版本自动归档到 `.brief.history.md`）。Codex 优先同轮 steer，Grok 经 session 续跑，Claude 与 `agy` 经 inbox 投递。
- **清理**：普通历史清理默认 7 天，`fleet-go clean --older-than 7d`；证据与备份按 [操作细则](references/operations.md#清理) 单独核实。
- **GCP 工作区（实验）**：配置 `.gcpx.json` 并用 `gcpx ws new/run/rm` 管理远端重活工作区；实验开关 `FLEET_GCP_WORKSPACE_EXPERIMENTAL=1` + `--workspace gcp`，失败不静默回退本机，不用于生产发布。详见源码仓 `agent-fleet/gcpx.example.json` 与 [CLI 参考](references/fleet-go.md)。

## 参考目录

- [许愿提炼](references/wish-distillation.md) · 从意图推出许愿指令的想法、四类推导示例、没见过的任务怎么办、尺度与诚实。
- [派单纪律](references/dispatch-discipline.md) · 写五段式 brief、止损闸门、质疑机制、独立复核与派单复盘。
- [fleet-go](references/fleet-go.md) · 参数、上下文指针（`--skill` / `context-map.json`）、场景、工作树与改派。
- [巡检与换班](references/patrol-and-handoff.md) · 巡检、park、无进展监督、长单安全换会话与交班。
- [评审团](references/review-panel.md) · 难单/久拖/反复返工时的多视角减法评审、触发条件与裁定模板。
- [记忆规范](references/memory.md) · 规则去重、归属与整理触发点。
- [执行者与选人](references/executors.md) · 三段式骨架、能力表、选执行者与选复审者的顺位。
- [换手顺位](references/fallback-chains.md) · 执行者不可用或需要应用内工具时怎么换手。
- [操作细则](references/operations.md) · 后台启动、清理、插话和网页通道。
- [账本](references/ledger.md) · 记分、复核配对与自然结论解析。
- [Codex](references/codex-coding.md) · [Grok CLI](references/grok-cli.md) · [OpenAI API](references/openai-bridge.md) · [文案规范](references/copy-voice.md) · [多模态](references/media.md) · [JEV](references/judge.md)

`copy` 和 `bulk` 走 `agy` 订阅 CLI（`FLEET_AGY_BIN`/`FLEET_AGY_MODEL`/`FLEET_AGY_MAX_PARALLEL` 可选）；`agy` 不可用时的顺位见[执行者与选人](references/executors.md)。
