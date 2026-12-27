---
name: agent-fleet
description: 管理派单、监听、追问、复核与验收。Codex App 默认用原生子智能体，跨模型或独立工单可用 Fleet CLI。
allowed-tools: Bash(fleet-go context*)
---
# agent-fleet
!`fleet-go context`

开工先读上方上下文（未展开时运行 `fleet-go context`）和项目 `.agent-fleet/README.md`（如有）。已受派的执行者按 brief 和授权执行，不递归派单。

## Codex App 原生派单

仅在 Codex App 主会话中，默认用宿主原生子智能体（subagent）。主会话负责澄清需求、拆单、调度、跟踪、验收与汇报。调研、分析、创作、修改、测试和记忆写回均交执行者。Codex CLI、Claude 和其他宿主沿用原有流程。

用户点名渠道或模型时严格遵守。App 内仅在用户明确要求 CLI，或原生能力无法满足跨模型或独立工单需求（如远端执行、用 runId 跨会话追踪）时，才按授权走下方 Fleet CLI 流程。原生工具缺失或执行失败时，在原渠道重试或报告阻塞，禁止静默换线或由主会话接手。

1. 按[派单纪律](references/dispatch-discipline.md)写 brief，交代目标、范围、授权、期限、验收与交付物。用宿主工具（如 `spawn_agent`）派发并记录实际返回的标识。
2. 通过宿主消息和等待（如 `wait_agent`）监听。逐条处理追问、异议与进度，用 `send_message` 答复或补充约束。超时先查状态（如 `list_agents`），对未结束的单继续监听至终态。
3. 核对交付物与验证证据。需独立复核时另开只读子智能体，缺项交执行者补齐。按[运维规则](references/operations.md)巡检、换班，逐单记录验收结果或阻塞原因。

原生单不启动 Codex CLI，不用 `fleet-go new` 或项目的 CLI 备用流程重复派单，不生成 Fleet runId，也不用 `fleet wait`、`fleet close` 或 Bash 后台监听。

## Fleet CLI 命令（配`run_in_background:true`，禁`&`/`nohup`）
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

每轮 15 分钟巡检必做四步：对齐主要方向；清点定时任务、子代理与后台命令、fleet 派单三类后台并逐个处置；复盘用户消息和未履行的承诺；清授权卡点，已授权的自己定、不再问用户。告警用 `fleet alerts ls` 查，优先看严重和超时未处理的单。判据、停删边界、定时任务存档和记录格式见 [运维规则](references/operations.md)「15 分钟巡检」。少一步即未完成。

派单及重挂监听都用 Bash 的 `run_in_background:true`，处理返回的全部事件后按输出重挂。处置和接手有审计记录。详见下方运维细则。

辅助：`fleet-go order show|set|clear` · `team` · `fleet judge` · `fleet media`。
渠道（分工见`~/.agent-fleet/README.md`，省`--to`默认 `apily-neon --xhigh` 优先，停用或无额度落 `agy`）：`--to gemini`（未点名 `--model` 时默认 `apily-neon --xhigh`，可用 `--model apily-neon|agy|agy-neon|agy-helium|agy-carbon|agy-sonnet|agy-opus|bailian-deepseek-flash|bailian-qwen4-max` 点名） · `--to gpt`（默认 Terra high，可用 `--terra`/`--sol`/`--astra` 点名，`--persistent` 选 Astra，推理可选 `--low|--medium|--high|--xhigh`，`--fast` 单独开启） · `--to grok|openai|claude|claude-api|gemini-app|jev`。

**点名铁律**：显式点名执行者或模型（含 `--to`、`--model`、`--terra`/`--sol`/`--astra`）就严格只用它；停用直接报错退出（需强派原通道用 `--override-order`），超并发或额度受限只排队或报错，绝不悄悄换线。安全拦截保留原终态并上报。详情见 [Codex 派单与复核](references/codex-coding.md)。

点名 Helium 时，别名和原生档位名都固定使用 `gemini-helium-xhigh`（agy 订阅）。台账和 `fleet ls` 均展示真实渠道（`Apily 接口` / `agy 订阅` 等），派单时打印「点名 X，实际 X」。

禁止长会话（所有执行者）：单个会话最多实际工作 1 小时，换班做法见 [运维规则](references/operations.md)「换班、报告与复核」。每回合都重发整段对话，会话越长每步越贵（实测 agy 一个 180 回合的会话累计约 4900 万 token）。拆单见 [派单纪律](references/dispatch-discipline.md)。agy 单个会话工具调用到 120 次（`FLEET_AGY_MAX_SESSION_STEPS`）自动在工具间隙结束，带报告和交接单开新会话接手。其他 Fleet CLI 执行者换班时不用 `fleet resume` 接着聊，改用 `fleet-go relaunch <名> --new-session` 或 `new <新名> --rework-of <原单>` 开新会话。agy 默认 `high`，深度调研才显式 `--xhigh`。

brief 派前思考与正文写法见 [派单纪律](references/dispatch-discipline.md)。授权、执行和报告格式见 [运维规则](references/operations.md)。
[Codex](references/codex-coding.md) [文案](references/copy-voice.md) [告警分诊（含复核后自动合入发布）](references/alerts-triage.md) [GPU](references/colab-gpu.md)
