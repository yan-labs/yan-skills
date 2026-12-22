---
name: agent-fleet
description: 用fleet/fleet-go多模型派单、状态、插话、续做与清理。
allowed-tools: Bash(fleet-go context*)
---
# agent-fleet
!`fleet-go context`

## 命令（配`run_in_background:true`，禁`&`/`nohup`）
```sh
fleet-go new inspect-docs --auth review --action 只读 --goal "核对入口" --body task.md --dry-run
# 派单最后一步必挂监听（没挂＝没派完）：单张去掉 --dry-run、不带 --no-wait，Bash 用 run_in_background:true，命令本身就是监听，等到终态或未答 ask 返回并打印重挂命令。
# 批量或用了 --no-wait：同一回复挂 fleet wait --any <全部 runId>（run_in_background:true）；返回后处理完，重挂还没结束的。
fleet wait --owner <会话> --follow  # 也可用 fleet wait --line <业务线>，后续派单自动纳入
# --body -读stdin;--auth review|readonly-web|local|local-commit|deploy-test|deploy-prod|paid;--report|--worktree|--for|--scene|--deploy-target
fleet ls [--all] [--owner <会话>] [--line <业务线>] [--disposition <处置状态>] [--sort duration]
fleet overtime [--json]  # 列出实际工作满 45/60 分钟仍在运行的 fleet 单和会话内子代理，有满 60 分钟的退出码 3
fleet asks --pending --line <业务线> --older-than 15m
fleet-go status [--line <业务线>] [--all]
fleet close <编号> --accepted  # 或 --archived "<原因>"、--superseded-by <替代单编号>
fleet wake --owner <会话>  # 超时先唤醒归属会话
fleet claim <编号> [--reason "<原因>"]  # 原子认领待认领单
fleet say <id> "<话>" [--ask <id>] # fleet-go amend <名> "<口径>" --say
fleet-go relaunch <名> [--to ...] # fleet resume <id> "<补>" | new <新名> --rework-of <原单>
fleet-go clean --older-than 7d    # fleet archive-runs | worktree prune <名> | stop <id>
```
批量派单用 `fleet-go new --batch manifest.json`。清单为 JSON 数组，每项是单张 `new` 命令的参数数组，整批共用一个监听。

每轮 15 分钟巡检必做两步。先用 `fleet ls` 清点全会话派单，用 `fleet overtime` 查超时并换班，处理自己的待回复和待验收，唤醒他人的停滞单。逐张处理置顶的待认领单，能接就认领，接不了就在单上留原因。再逐条复盘自上一轮以来的用户消息和未履行的承诺，补处理遗漏并记录数量。少一步即未完成。

派单及重挂监听都用 Bash 的 `run_in_background:true`，处理返回的全部事件后按输出重挂。处置和接手有审计记录。详见下方运维细则。

辅助：`fleet-go order show|set|clear` · `team` · `fleet judge` · `fleet media`。
渠道（分工见`~/.agent-fleet/README.md`，省`--to`自动分）：`--to gemini`(agy/`--model agy-neon|agy-helium|agy-carbon|agy-sonnet|agy-opus|bailian-deepseek-flash|bailian-qwen4-max`) · `--to gpt`（默认 Terra high，可用 `--terra` 点名，Sol 用于复核和复杂执行，`--astra` 用于设计，`--persistent` 选 Astra，推理可选 `--low|--medium|--high|--xhigh`，`--fast` 单独开启） · `--to grok|openai|claude|gemini-app|jev`。

`fleet-go` 派发的 Terra 新会话在首个请求遇到结构化模型、容量或额度故障时，最多改派 Sol 一次。安全拦截保留原终态并上报。Sol 原有的首请求改派规则见 [Codex 派单与复核](references/codex-coding.md)。

agy 只做施压调研，用 Neon（`--to gemini --model agy-neon`）；编码走 Codex Terra，复审走 Sol。点名 Helium 时，别名和原生档位名都固定使用 `gemini-helium-xhigh`。

禁止长会话（所有执行者）：单个会话最多实际工作 1 小时，换班做法见 [运维规则](references/operations.md)「换班、报告与复核」。每回合都重发整段对话，会话越长每步越贵（实测 agy 一个 180 回合的会话累计约 4900 万 token）。拆单见 [派单纪律](references/dispatch-discipline.md)。agy 单个会话工具调用到 120 次（`FLEET_AGY_MAX_SESSION_STEPS`）自动在工具间隙结束，带报告和交接单开新会话接手。其他执行者换班时不用 `fleet resume` 接着聊，改用 `fleet-go relaunch <名> --new-session` 或 `new <新名> --rework-of <原单>` 开新会话。agy 默认 `high`，深度调研才显式 `--xhigh`。

每轮巡检用 `fleet alerts ls` 查未关告警，优先看严重和超时未处理的单。

brief 派前思考与正文写法见 [派单纪律](references/dispatch-discipline.md)。授权、执行和报告格式见 [运维规则](references/operations.md)。
[Codex](references/codex-coding.md) [文案](references/copy-voice.md) [告警分诊（含复核后自动合入发布）](references/alerts-triage.md) [GPU](references/colab-gpu.md)
