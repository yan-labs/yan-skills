---
name: agent-fleet
description: 用本机 fleet / fleet-go 把编码、只读复核、调研、文案翻译、结构化判断、图片视频生成等任务派给后台执行者（Codex GPT 的 Sol/Astra、Claude 各档、Gemini、Grok、JEV），并覆盖 brief 写法、巡检换班、主会话交班、验收复核、派单复盘和 fleet 产物清理。用户点名 agent-fleet 或 fleet、说“让 Codex/GPT/Gemini/Grok 做某事”、要便宜模型或多模型并行、提到 Nano Banana/nanobanana/香蕉或 Kollab 图片视频音频能力、需要按调遣令和项目场景派单、处理在跑的后台任务，或说“清理一下”“清理 N 天/一周之前的日志/报告/截图”时使用。当前模型直接就能完成、无需派单的任务不触发；用户明确要直接操作 Codex CLI 原生命令（自选 sandbox、codex review、apply、resume）时用 codex；普通配图也可用 imagegen。
allowed-tools: Bash(fleet-go context*)
---

# agent-fleet

把清晰的目标交给合适的后台执行者，像托付资深同事一样写 brief、留出质疑空间，按结果与风险验收。

## 上下文

!`fleet-go context`

如果看到的是命令原文，手动运行 `fleet-go context`。优先级：用户当场指令 > 调遣令 > 项目层 > 全局层 > 源码默认；全局红线见 `AGENTS.md §4.1`。

## 派单流程

1. 对照调遣令与 `~/.agent-fleet/README.md` 选执行者与档位。
2. 按[派单纪律](references/dispatch-discipline.md)写人话 brief：说清目标与背景、标明初步想法欢迎审视、给出入口与硬边界、列出完成标准；brief 和回复不写要用户动手的步骤（用户无法动手，规则在 executor-guide）。`fleet-go new` 会自动附加精简执行共识（[executor-guide](templates/blocks/executor-guide.md)）、授权块与「开工前先看」上下文指针（含项目文档与 `--skill` / `context-map.json`）。
3. 先跑 `fleet-go new ... --dry-run` 核对模型、路径、授权与样板占比，确认无误再去掉 `--dry-run` 启动。
4. 一次后台工具调用只放一条启动命令（工具 `run_in_background:true`，不加 `&`/`nohup`），确认拿到 `runId`；按[巡检与换班](references/patrol-and-handoff.md)挂会话巡检。
5. 收到 `challenge` 异议信号时最高优响应（在线 ≤10 分钟内用 `fleet say <runId> ... --ask <id>` 给出采纳 / 调整 / 坚持原案裁定）。
6. 终态回来后对照实际产物、提交和回读结果验收；按 `AGENTS.md §4.3` 风险分档决定是否另起独立复核（参数按下方路由表选档，`--for <名>` 关联原单）。
7. 收尾清理本单临时目录、进程与已合回的 worktree；发生返工或拦截时按[派单纪律](references/dispatch-discipline.md#派单复盘)与[记忆规范](references/memory.md)按需更新规则（无变化不写）。

## 结果判定与收尾

报告是自然中文，runtime 只读「## 结论」第一行的开头词（完成 / 部分完成 / 受阻 / 需裁定；复核写可放行 / 不可放行），唯一写法见 [report-guide](templates/blocks/report-guide.md)；旧单的 `V1｜…` 与 `LEDGER:` 仍兼容，新单不要再写。

- 判定依据：先看运行终态与 `yield` 状态（`handoff` / `park` / `blocked`），再看结论首行与实际产物/git 改动。
- 发现未完成且在授权内可推进时再续做；真缺授权或外部输入按缺口处理，不虚构外部负责人。
- 合回并推送后再删本单 worktree 和本地分支；未合回则保留并在报告「收尾」写明释放条件。

## 路由入口

默认分工与禁派约束统一维护在 `~/.agent-fleet/README.md`，临时可用性见调遣令。下表只列常用 CLI 参数：

| 任务 | 参数 |
|---|---|
| 编码、文档、取证、监督 | `--to gpt`（链路调研、规划和决策用 Astra（`--astra`），普通执行默认 Terra，复杂后端或重要执行用 Sol（`--sol`）。独审与 maker 换档：Terra 做、Sol 审，Sol 做、Astra 审。fast 默认关闭。Luna 停派） |
| 只读代码复核 | Terra 做，用 `--to gpt --sol --review`；Sol 做，用 `--to gpt --astra --review`。其他执行者可选 `--to grok --review` 或 `--to gemini --auth review --action 只读`；选谁见全局 `~/.agent-fleet/README.md`「独立复核」 |
| 文案、翻译、编码、调研、规则重构 | `--to gemini`（批量文案 `--bulk`；非文案单在独立 worktree 用 `agy` 执行，按 brief 授权操作） |
| 视觉设计、复杂编码、轻量核对 | `--to claude --tier sonnet` / `opus` / `haiku`（架构判断 `executor-fable`） |
| 视频、图片、社媒调研 | `--to grok`（媒体加 `--make image|video`） |
| 结构化判断 / OpenAI API | `--to jev`（`fleet judge`）/ `--to openai` |

## 快速派单

```sh
printf '%s\n' "## 入口" "仓库: $PWD" "## 做到什么算完成" "1. 核对 README 的文档入口并给出结论" \
  | fleet-go new inspect-docs --to gpt --auth review --goal "核对文档入口" --action 只读 --body - --dry-run
```

确认预览后去掉 `--dry-run`。更多参数（`--skill`、`--worktree`、`--scene`、`amend`）见 [CLI 参考](references/fleet-go.md)。

## 监督、插话与清理

- **巡检与异议**：有在途单必须挂会话巡检；频率、全线路核查、现场处置与汇报详见 [巡检与换班](references/patrol-and-handoff.md)。
- **评审团**：难单久拖或反复返工命中触发条件时，主线程按 [评审团](references/review-panel.md) 派多视角只读评委（`--scene review-panel`）做减法，汇总后用 `fleet say` / `fleet-go amend` 下发裁定。
- **插话与修订**：在途任务用 `fleet say <runId> "..."`；同时更新 brief 用 `fleet-go amend <名> "<补充>" --say`（旧版本自动归档到 `.brief.history.md`）。Codex 优先同轮 steer，Grok 经 session 续跑，Claude 与 `agy` 经 inbox 投递。
- **清理**：普通历史清理默认 7 天，`fleet-go clean --older-than 7d`；证据与备份按 [操作细则](references/operations.md#清理) 单独核实。
- **GCP 工作区（实验）**：配置 `.gcpx.json` 并用 `gcpx ws new/run/rm` 管理远端重活工作区；实验开关 `FLEET_GCP_WORKSPACE_EXPERIMENTAL=1` + `--workspace gcp`，失败不静默回退本机，不用于生产发布。详见源码仓 `agent-fleet/gcpx.example.json` 与 [CLI 参考](references/fleet-go.md)。

## 参考目录

- [派单纪律](references/dispatch-discipline.md) · 写五段式 brief、止损闸门、质疑机制、独立复核与派单复盘。
- [fleet-go](references/fleet-go.md) · 参数、上下文指针（`--skill` / `context-map.json`）、场景、工作树与改派。
- [巡检与换班](references/patrol-and-handoff.md) · 巡检、park、无进展监督、长单安全换会话与交班。
- [评审团](references/review-panel.md) · 难单/久拖/反复返工时的多视角减法评审、触发条件与裁定模板。
- [记忆规范](references/memory.md) · 规则去重、归属与整理触发点。
- [换手顺位](references/fallback-chains.md) · 执行者不可用或需要应用内工具时读。
- [操作细则](references/operations.md) · 后台启动、清理、插话和网页通道。
- [账本](references/ledger.md) · 记分、复核配对与自然结论解析。
- [Codex](references/codex-coding.md) · [Grok CLI](references/grok-cli.md) · [OpenAI API](references/openai-bridge.md) · [文案规范](references/copy-voice.md) · [多模态](references/media.md) · [JEV](references/judge.md)

`copy` 和 `bulk` 默认走 `agy` 订阅 CLI（`FLEET_AGY_BIN`/`FLEET_AGY_MODEL`/`FLEET_AGY_MAX_PARALLEL` 可选）；订阅不可用直接报错由派单方改派，不静默切网关。

派单统一用许愿式写法：写清想要的终局和高目标（追求数量级提升），由执行者自己找路径；保留授权、红线、TEST 先行、生产走流水线和独审等硬边界。默认附加许愿块；仅纯机械或单步发布单可用 `--no-ambition` 关闭，不造假数字、不删测试。
