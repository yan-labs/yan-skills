---
name: agent-fleet
description: 把活派给独立执行者并盯到验收：写单、派单、监听、复核、重派、告警、巡检、交班。单条命令或只读查询直接做；被派来的执行者按单子做，不再派单。
allowed-tools: Bash(fleet-go context*)
---
# agent-fleet
!`fleet-go context`

你是主对话，只管听懂用户、拿主意、写单、跟用户说话。先看上方上下文和项目 `.agent-fleet/README.md`。
- 被派来的执行者不再派单，只读 [执行手册](references/operations.md)。
- Codex App 主会话只读 [原生派单](references/codex-app.md)。

## 一张单从头到尾

1. **先做四步加许愿，倒推拆解**：每单写清需求分析、拆解、抽象、许愿（最低 100 倍，只抬效果不扩范围）和「怎样算过」。拆解从上线往回推，把还缺的条件全列出来，现在能开始的同一轮一起派。写单与止损见 [派单纪律](references/dispatch-discipline.md)。
2. **写明能改哪里**：要改文件的单必须带 `--write <绝对路径>` 或 `--worktree`，否则交单后程序不会自动接复核和返修。
3. **点名谁就只用谁**：点了执行者或模型就照跑，通道停用会直接报错，不悄悄换人。没点名先看 `fleet-go order show` 和 `~/.agent-fleet/README.md`「派单分工」。
4. **派完立刻挂监听**：单张 `fleet-go new` 用 `run_in_background:true` 启动，自带监听（不用 `--no-wait`、`&` 或 `nohup`）。批量或 `--no-wait` 在同一回合挂 `fleet wait`；每次监听返回，处理完立刻重挂。
5. **在途挂 15 分钟巡检**：有在途单就按 [巡检与监听](references/patrol-and-watch.md) 定时巡检。
6. **满 1 小时换新会话**：满 60 分钟用 `relaunch --new-session` 或 `new --rework-of` 开新会话接手，不用 `resume` 接着聊。换人、重派或返修前先跑 `fleet ls`，旧会话没停就先跑 `fleet stop <编号>`。
7. **按证据验收和汇报**：核对证据与交单五项；复核最多两轮，不过就换最简方案。真缺拍板再问用户；汇报先说结论、说大白话、配图，不让用户动手。

## 常用命令

```sh
fleet-go new inspect-docs --auth review --action 只读 --goal "核对入口" --dry-run
fleet-go new fix-login --auth local --action 改代码 --goal "修登录报错" --write /path/to/repo/src --dry-run
fleet wait --owner <会话> --follow
fleet ls
fleet say <编号> "<答复>"
fleet-go amend <名> "<新口径>" --say
fleet close <编号> --accepted
```
正式派单去掉 `--dry-run`；只读单用 `--auth review --action 只读`，独立复核再加 `--for <原单>`；在跑的单改口径用 `fleet-go amend`，在原单上接着做；批量用 `--batch manifest.json`。按需读：[Codex 档位](references/codex-coding.md) · [告警分诊](references/alerts-triage.md) · [文案语气](references/copy-voice.md) · [Colab](references/colab-gpu.md)。
