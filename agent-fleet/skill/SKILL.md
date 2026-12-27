---
name: agent-fleet
description: 派单给独立执行者、监听进度与追问、复核并验收。用户说派单、派个人做、并行跑、跑到哪了、复核一下、没人接、重派、查告警或巡检时用。单条现成命令或简单只读查询直接做，不派单；已受派的执行者按 brief 干活，不递归派单。
allowed-tools: Bash(fleet-go context*)
---
# agent-fleet
!`fleet-go context`

先看上方上下文（未展开跑 `fleet-go context`）和项目 `.agent-fleet/README.md`。已受派执行者不递归派单。

## 最常漏的六条

1. **派前四步 + 许愿 ≥100 倍**：写需求分析、拆解、抽象、许愿（只抬效果不扩范围），否则只交应付版。见 [派单纪律](references/dispatch-discipline.md)。
2. **派完必挂监听**：单张 `fleet-go new` 配 `run_in_background:true`（不加 `--no-wait`，禁 `&`/`nohup`）；批量或 `--no-wait` 同回合挂 `fleet wait --owner <会话> --follow`，不挂会漏追问和终态。
3. **点名谁就只用谁**：显式点了执行者或模型就严格照跑，停用报错退出（强派用 `--override-order`），绝不悄悄换线。未点名看 `fleet-go order show` 和 `~/.agent-fleet/README.md`。
4. **单会话 ≤1 小时**：45 分收口，60 分开新会话换班（`relaunch --new-session` 或 `--rework-of`，不用 `resume` 续长聊），防会话变长变贵跑偏。
5. **在途挂 15 分钟巡检**：查方向重排、三类后台、漏消息和授权卡点。见 [巡检与监听](references/patrol-and-watch.md)。
6. **三关、两轮、说人话配图**：找用户前过三关（`AGENTS.md §4.1`）；复核最多两轮，不过换最简（`AGENTS.md §4.3`）；先结论再配图，用户无法动手，不推操作给用户。

## 高频命令（配 `run_in_background:true`）

```sh
fleet-go new inspect-docs --auth review --action 只读 --goal "核对入口" --body task.md --dry-run
# 正式去 --dry-run；--body - | --line | --auth review|readonly-web|local|local-commit|deploy-test|deploy-prod|paid | --report | --worktree | --for | --scene | --deploy-target
fleet wait --owner <会话> --follow      # --no-wait 或事件处置完重挂（可用 --line）
fleet ls [--owner <会话>] [--line <线>] # 查在途、待回复、待验收、待认领
fleet say <runId> "<答复>" [--ask <id>] # 回提问；改口径 fleet-go amend <名> "<口径>" --say
fleet close <编号> --accepted           # 结单（或 --archived / --superseded-by）
```
批量 `fleet-go new --batch manifest.json`；换班/换人 `fleet-go relaunch <名> --new-session [--to ...]`。

## 按时机查阅

- 写 brief、拆阶段、发布止损：[派单纪律](references/dispatch-discipline.md)
- 15 分钟巡检、认领、归档与工具：[巡检与监听](references/patrol-and-watch.md)
- Codex App 主会话用原生子智能体：[Codex App 原生派单](references/codex-app.md)
- 查 Codex 参数档位、复制复核提示词：[Codex 档位与复核](references/codex-coding.md)
- 查告警、认领关单、告警 PR 合入：[告警分诊](references/alerts-triage.md)
- 对外文案套语气块：[文案语气](references/copy-voice.md)
- 用 Colab 免费 GPU：[Colab GPU](references/colab-gpu.md)
- **接单人**执行、等待、换班与交单：[执行手册](references/operations.md)（自动附路径，主对话不读）
