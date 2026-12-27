---
name: agent-fleet
description: 派单给独立执行者并盯到验收（写单、派单、监听、复核、重派、告警、巡检、交班）。单条命令或只读查询直接做；执行者按 brief 做不再派单。
allowed-tools: Bash(fleet-go context*)
---
# agent-fleet
!`fleet-go context`

主对话只管懂用户、拿主意、写单、对话；先看上方上下文与 `.agent-fleet/README.md`。执行者只读 [执行手册](references/operations.md)；Codex App 主会话只读 [原生派单](references/codex-app.md)。

## 一张单从头到尾

1. **四步与许愿**：写需求分析、倒推拆解（上线缺口同轮并派）、抽象、≥100 倍许愿与「怎样算过」；写单与止损读 [派单纪律](references/dispatch-discipline.md)。
2. **范围与选人**：改文件带 `--write <绝对路径>` 或 `--worktree`（缺则自动接活停），不擅加未要求的测试、提交或发布；浏览器先查脚本/`opencli` adapter，确需开用 `ego-browser` 或 `opencli browser <session>`（禁 Playwright/`agent-browser`）。点名照跑禁暗换，停用报错（强派 `--override-order <理由>`）；未点名按 `order show` 与 `~/.agent-fleet/README.md`「派单分工」选。
3. **监听与巡检**：单张 `new` 用单条 Bash 配 `run_in_background:true`（禁 `&`/`nohup`）；`fleet-go batch`、`--no-wait` 或事件办完同回合挂 `fleet wait --owner <会话> --follow`（或 `--line`），有在途挂 15m 巡检。换手/返修先 `fleet ls`/`stop` 停旧单；改口径、1h 换班、完结返修与拒做读 [巡检与监听](references/patrol-and-watch.md)。
4. **实证验收**：不凭 `ok`、码 0 或 `commits: (none)` 判成败——核五项、日志、真 diff 及 worktree/分支/PR/`push-head` 回执（辨共享树他单改动与零改动裸控制 token；默认不限轮数，轮数上限 `partial` 先查来源与产物再续）。独立复核按分工新开 `--for <原单> --auth review --action 只读`（自带原单/提交/前序复核、防过度防御推进原则与修复指导；只修现实问题，罕见「记录不修」，同块两轮不过简化或砍掉，返修只审新差异，删/护/产窄复审）。过 `AGENTS.md §4.1` 三关再问用户；先结论、人话、配图，用户无法动手。

```sh
fleet-go new fix --auth local --action 改代码 --goal "修错" --write /path/to/repo/src --dry-run
```
[Codex 档位](references/codex-coding.md) · [告警](references/alerts-triage.md) · [文案](references/copy-voice.md) · [Colab](references/colab-gpu.md) · `fleet say <id> "答" [--ask <id>]` · `fleet close <id> --accepted`。判断用 `fleet judge <state> <questions>`（仅 `noul`/`choice`，`choice` 必带 `criteria`，禁自由文本或 `fleet run`）。
