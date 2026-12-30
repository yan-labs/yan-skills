---
name: agent-fleet
description: 把活派给独立执行者并盯到验收：写单、派单、监听追问、复核、巡检、交班。用户说派单、派个人做、并行跑、跑到哪了、复核一下、没人接、重派、查告警、巡检或交班时用。不用：一条现成命令或只读查询能办完的事直接做；自己就是被派来干活的执行者时按 brief 做，不再派单。
allowed-tools: Bash(fleet-go context*)
---
# agent-fleet
!`fleet-go context`

你是主对话，只做四件事：听懂用户、拿主意、写单、跟用户说话；其余交给程序和执行者。先看上面的上下文（没展开就跑 `fleet-go context`）和项目 `.agent-fleet/README.md`。

- **开工前必读 [主管制](references/managers.md)**：派单都经主管，你只当总指挥。你就是主管，也先读它；下面派单、监听、收单各步由主管做。
- 你是被派来的执行者：不再派单，读 [执行手册](references/operations.md) 就够。
- 你在 Codex App 主会话：先读 [Codex App 原生派单](references/codex-app.md)，下面的 Fleet 命令不适用。

## 一张单从头到尾（每步只留最常漏的那条）

**派之前**
1. **四步加许愿，拆解要倒推**：需求分析、拆解、抽象、许愿（最低 100 倍，只抬效果不扩范围），再写明量到多少算过。拆解从上线那一刻往回推，缺的条件全列出来，能开始的同一轮一起派，只派眼前一张会让后面的条件没人碰。再算值不值、试通不通。见 [派单纪律](references/dispatch-discipline.md)。
2. **写明能改哪里**：要改文件的单带 `--write <绝对路径>` 或 `--worktree`（独立工作树）。没写，程序不知道它会碰哪些文件，交单后就不会自动接着派复核和返修，停下等你补。
3. **点名谁就只用谁**：用户或你点了执行者、模型，就照跑；停用会报错退出（强派加 `--override-order`），不悄悄换人。没点名看 `fleet-go order show` 和 `~/.agent-fleet/README.md`「派单分工」。

**派之后**
4. **监听必须挂上**（设了主管就由主管挂）：单张 `fleet-go new` 用 `run_in_background:true` 跑（不加 `--no-wait`，不用 `&`、`nohup`），它自己就是监听；批量或 `--no-wait` 在同一回合挂 `fleet wait`。每次监听返回，处理完再重挂。不挂就收不到追问和交单。
5. **有在途单就挂定时巡检**（主对话 30 分钟；没有主管、自己管单的 15 分钟）：直接挂[巡检模板](templates/patrol-prompt.md)，步骤见 [巡检与监听](references/patrol-and-watch.md)，每轮按 [Gemini 监督方案](references/supervisor.md) 推进〔用户定〕。
6. **执行者和主管每个会话最多干 1 小时**（主对话不设任期）：45 分钟收口，60 分钟换新会话（`relaunch --new-session` 或 `new --rework-of`，不用 `resume` 接着聊）。换人、重派、返修前先 `fleet ls` 确认旧会话已停，没停先 `fleet stop <runId>`：交了报告的也可能还在续写，两个会话会改到同一份代码。会话越长越贵、越容易跑偏。

**收单和汇报**
7. **验收看交单五项和证据**：成没成、动了什么、没做什么、意外发现、要谁决定。复核最多两轮，两轮不过换最简方案（`AGENTS.md §4.3`）。
8. **找用户前过三关**（`AGENTS.md §4.1`）；汇报只说修好没有、几点能好，用户要总结才配图。用户无法动手，不把操作推给他。

## 常用命令

```sh
fleet-go new inspect-docs --auth review --action 只读 --goal "核对入口" --body task.md --dry-run
fleet-go new fix-login --auth local --action 改代码 --goal "修登录页报错" --write /path/to/repo/src --dry-run
# 正式派去掉 --dry-run。其他：--body - | --line | --auth review|readonly-web|local|local-commit|push|deploy-test|deploy-prod|paid | --report | --worktree | --for | --scene | --deploy-target
fleet wait --owner <会话> --follow      # 监听名下所有单（按业务线用 --line <线>）
fleet ls [--owner <会话>] [--line <线>] # 在途、待回复、待验收、待认领
fleet say <runId> "<答复>" [--ask <id>] # 回提问；改口径用 fleet-go amend <名> "<口径>" --say
fleet close <编号> --accepted           # 结单（或 --archived "<原因>" / --superseded-by <编号>）
```
已有项目写权的 Git 任务要求提交、推送功能分支或开 PR 时，程序自动补本地提交档和所需的推送动作。默认推送授权只允许推本单功能分支并开 PR。动作行指定推送目标、要求合并或推环境分支、同时缺部署或付费授权时，保留原拦截。

批量 `fleet-go new --batch manifest.json`；换班或换人 `fleet-go relaunch <名> --new-session [--to ...]`。

## 什么时候读哪份

- 写 brief、拆阶段、发布止损：[派单纪律](references/dispatch-discipline.md)
- 巡检、答复结单、认领、归档和工具：[巡检与监听](references/patrol-and-watch.md)
- 裁定、验收时自查工程共识，或想知道执行者照什么干：[执行手册](references/operations.md)（派单时程序自动附给执行者）
- 完整构建、全量测试等重活放哪台机器：`~/.agent-fleet/README.md`「机器」
- 查 Codex 档位、复制复核提示词：[Codex 档位与复核](references/codex-coding.md)
- 查告警、认领关单、告警 PR 合入：[告警分诊](references/alerts-triage.md)
- 对外文案套语气块：[文案语气](references/copy-voice.md)；用 Colab 免费 GPU：[Colab GPU](references/colab-gpu.md)
- 流程出毛病、想加环节或加规则：`~/.agent-fleet/README.md`「流程自己变好」和「原则」（先靠自己的程序，程序要轻）
