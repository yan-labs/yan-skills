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
# --body -读stdin;--auth review|readonly-web|local|local-commit|deploy-test|deploy-prod|paid;--report|--worktree|--for|--scene|--deploy-target
fleet-go status [--all] [--json]  # fleet status --running | tail/wait <id|latest> | read <名>
fleet say <id> "<话>" [--ask <id>] # fleet-go amend <名> "<口径>" --say
fleet-go relaunch <名> [--to ...] # fleet resume <id> "<补>" | new <新名> --rework-of <原单>
fleet-go clean --older-than 7d    # fleet archive-runs | worktree prune <名> | stop <id>
```
辅助：`fleet-go order show|set|clear` · `team` · `fleet judge` · `fleet media`。
渠道（分工见`~/.agent-fleet/README.md`，省`--to`自动分）：`--to gemini`(agy/`--model apily-neon --xhigh|bailian-deepseek-flash|bailian-qwen4-max|agy-carbon|agy-sonnet|agy-opus`) · `--to gpt`(Astra/`--sol|--low|--high|--xhigh|--fast`) · `--to grok|openai|claude|gemini-app|jev`。

正文写四步(需求分析/拆解/抽象/许愿目标+基线)+「用户无法动手」；脱敏`[REDACTED]`；`--auth review`仅控只读权限，正式复核加`--for <原单>`或`--review`；看`## 结论`首行(完成/部分完成/受阻/需裁定;复核:可放行/不可放行)。
[运维](references/operations.md) [纪律](references/dispatch-discipline.md) [Codex](references/codex-coding.md) [文案](references/copy-voice.md) [告警分诊（含复核后自动合入发布）](references/alerts-triage.md) [GPU](references/colab-gpu.md)
