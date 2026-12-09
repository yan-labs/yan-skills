# 监督、巡检与换班

有在途单必挂会话巡检：每 15 分钟用 CronCreate `7,22,37,52 * * * *`（提示词以「【15 分钟巡检】」开头，7 天到期仍有在途单就续挂，全局空清单用 CronDelete 撤销）。挂载必须在主会话内才能叫醒主会话裁定。

## 快照巡检分工

每轮主会话先 `fleet status --running` + `fleet-go patrol --summary`，派一张快照巡检单，自己只读一两句摘要（候选全不可用时退回主会话自己查）：
- **派法**：`fleet-go new patrol-<时刻> --scene snapshot-patrol --body -`（带时间窗与在途 `runId`），15 分钟巡检派 **Neon**（省 `--to` 自动优先选 Neon，**不派 GPT**）。
- **盯两件事**：是否卡住/空等（目标：停滞 15 分钟内处理、等待浪费趋近 0），以及对照每条线的许愿目标核查基线与实测进展。
- **权限边界**：停滞催办、按 brief 已有裁定续做、清残留进程、记状态行由巡检做；未答 `[CHALLENGE]`、方向/目标变更、授权边界升级主会话拍板（技术决策交 Neon、Carbon 或再加 Fable/Opus 判断，不用 GPT 做决策）。
- **产出**：往 `.agent-fleet/patrol-status.md`（无项目层写全局）追加一行，回一两句以「需要裁定：」或「无需裁定：」开头的摘要。每轮同步简报给用户（有变化说一两句，无变化带过）。

## 三种场景与自动监督

| 场景 | 必需输入 | 结束条件 |
|---|---|---|
| `snapshot-patrol` | 全在途 `runId`、时间窗、读取入口 | 每单给判断与建议动作，在跑也可交 |
| `wait-terminal` | 精确对象、版本/SHA、终态与回读 | 唤醒后完成回读，二次超时记受阻 |
| `watch-window` | 起止时间、间隔、指标、命令与阈值 | 窗口完且采样齐，异常附裁定 |

自动监督重点核查五项：① **未答信号**（`challenge`/`decision` 超 10 分钟急报、超 15 分钟 `overdue`）；② **无进展打转**（`no-progress`，重复命令或活跃 60 分钟无新产物自动提醒，持续无进展安全停手交回）；③ **等待异常**（`after:`/`at:` 未到点算正常 `valid-wait`，到点未醒或超时算 `stale-wait`）；④ **死进程/孤儿**；⑤ **评审团建议**（`patrol --summary` 对活跃 ≥3h、累计 `challenge` ≥2 次或持续 `no-progress` 的非豁免单只提建议，交主线程按[评审团](review-panel.md)拍板）。用 `fleet watch patrol --record-reviews` 写回裁定避免重复查。

**逐单读挂起项（每轮必做）**：对 status 里每张非 running 的单（parked、blocked、waiting），都读它 `.asks` 里所有还没回复的条目（不只最后一条；`review` 类请求要派复核，`challenge`/`decision`/`resource` 要裁定）和最新的 `.yield`，不论问题是什么时候提的；凡是在等派单方回复（`who` 是派单主会话、ask 未答、yield 无 `resolvedAt`）的，当轮裁定并用 `fleet say … --ask <id>` 回复；blocked 或墙钟近 3 小时的，直接 `stop` 再 `amend` 续做，写明「不必等回复」。只扫最近 15 分钟新冒出来的 ask 会漏掉早先没答的问题（2026-12-09 一张单因此卡了近 3 小时）。

## 席位信箱、Park 与长单换会话

- **信箱**：Claude hook 调 `fleet watch hook` 回传本席在途与未读（`fleet watch status|listen|ack`，库在 Mini `~/.agent-fleet/watch/mailbox.sqlite3`）；接班用原 `FLEET_LINE`。
- **Park**：外部等待先做独立事项，再 `fleet park --until <条件> --timeout <时限> --say <醒后首动作>`（长命令用 `fleet bg` 拿 `job:<id>`，Actions 用 `gh-run:<URL>@<SHA>`）；park 释放槽位，二次超时记受阻。
- 服务作业可用 `fleet bg --ready-fd -- <命令>`：命令在自己的健康检查通过后向文件描述符 3 写入 `READY` 加换行（例如 `printf 'READY\n' >&3`），作业记为 done、`exitReason=ready-signal`，服务继续运行；就绪前命令退出则记为 failed。此状态证明就绪信号，不代表服务之后永久健康或命令退出成功；不要将 fd 3 暴露给不可信的子进程。
- **长单换会话与交班**：
  - **Codex 自动换会话**：活跃达 2.5h 或上下文达 160k tokens 时每 5 分钟提醒安全点 `fleet handoff`，自然结束或连提醒 3 次后进入无工具交接回合（写五项交接单并确认无进行中外部写入，再开新 `threadId`；阈值可用 `FLEET_HANDOFF_*` 调）。
  - **Claude / agy / Grok**：约 5 小时且日志/产物停更时发 `fleet say` 要求换班，执行者写 `.checkpoint.md` 后结束本轮，派单方据快照 relaunch（新名接班传 `--task-id` 归并）。
  - **主会话交班**：核实真实在途 `runId`、两机盘点清理、交接方向与在途状态，接班确认后再撤旧会话定时。
