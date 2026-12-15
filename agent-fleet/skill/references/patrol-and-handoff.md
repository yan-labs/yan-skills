# 监督、巡检与换班

有在途单必挂会话巡检：每 15 分钟用 CronCreate `7,22,37,52 * * * *`（提示词以「【15 分钟巡检】」开头，7 天到期仍有在途单就续挂，全局空清单用 CronDelete 撤销）。挂载必须在主会话内才能叫醒主会话裁定。

**每派一张新单、新冒出一个挂单（parked、等回复、后台作业、Claude 子代理、复核单）就当场改巡检提示词**：提示词逐项列全部在途项的 runId 或任务名、`.asks` 路径、报告路径和下一步，旧项完成才删；每轮按清单逐项读输出（status、全部未答 ask、报告「## 结论」、子代理和后台作业的完成通知），一项不漏。

## 快照巡检分工

每轮主会话先读状态文件里的用户目标和修正记录（方向锚），运行任务线对账脚本，再派快照巡检单，读一两句摘要（候选全不可用时退回主会话自己查）：
- **派法**：按 `~/.agent-fleet/README.md`「派单分工」选执行者。命令用 `fleet-go new patrol-<时刻> --scene snapshot-patrol --body -`，写明线名、状态文件路径与时间窗。
- **盯两件事**：是否卡住/空等（目标：停滞 15 分钟内处理、等待浪费趋近 0），以及按方向锚逐行念进度；未派、零进展、逾期置顶。
- **权限边界**：停滞催办、按 brief 已有裁定续做、清残留进程、记状态行由巡检做；未答 `[CHALLENGE]`、方向/目标变更、授权边界升级主会话拍板。
- **产出**：往 `.agent-fleet/patrol-status.md`（无项目层写全局）追加一行，回一两句以「需要裁定：」或「无需裁定：」开头的摘要。每轮给用户一两句简报，先说哪件事有变化、有什么影响、谁来处理。无变化就简说。巡检记录和简报先查自明性，单名、变更请求（PR）编号前用一句话说明任务或改动。

## 方向锚与处置

每条线只用现有状态文件顶部的 `## 方向锚`（≤20 行），开工/接班先核对用户原话和任务清单（worklist）；需求改变当轮先更新锚再派单。三块：初始指令 A、修正 C、增项 E；一项一行，例如：

```
- A1 清理过期日志和临时文件 — cleanup-a、cleanup-b｜在途｜下次必动时间=<YYYY-MM-DD>T15:07:00+08:00
- C1 加快日志和临时文件清理 → A1｜在途｜下次必动时间=<YYYY-MM-DD>T15:07:00+08:00
- E1 核实日志保留期限 — old-research｜已交付（结论归 A1）
```

关联单名放在 ` — ` 后、`｜` 前，使用顿号分隔；修正可指向其他锚项 ID。已交付、已移交（写接收方）、用户取消、已落实、已作废（写理由）可移至下方流水。每项下次必动时间用带时区的 ISO 时间；到点没动置顶标红。对不同名不同 taskId 的明确接替，在新锚项末尾加 `｜已接替=旧单名、旧单名`；其他终态单结论归属写一句并用 `｜已处置=单名` 标识，不新建台账、不要求手工 close。

派单 `fleet-go new <名> --line <线名>`，或设置 `FLEET_LINE`；换班沿用原线名，重派保留原线名，缺省仅提醒。Mini 运行 `node ~/.agent-fleet/runtime/current/agent-fleet/bin/fleet-line-check.mjs --line <线名> --anchor <状态文件>`，只读三表：在途、待处置（含活跃未答 ask）、零进展或逾期；零进展表另按全机列排队异常（判定见[排队单自动改道](fallback-chains.md#排队单自动改道)），这类单常不在任何线里，当轮处置。旧 run 仅按锚内明确单名及 taskId 兜底，不能把同仓其他线混进来；交班回溯缺名补锚；一次性历史回放可用 MacBook 回溯脚本末尾加 `--names-only` 输出单名临时文件，Mini 对账加 `--legacy-names <文件>`（不作为台账，回放后删除）。同 taskId 或同名单的新 run 自动消旧 failed/stopped；done 复核无未答自行消单；parked 沿用 valid-wait/stale-wait，读取已记录的运行状态、等待条件与 observation，不刷新探针；终态不列旧 ask，剩余终态/研究单核结论去向。首次出方案、受阻、满 1h 抽核方向一致性，不每轮逐单重审方案。

巡检提示词只要求按方向锚逐项说清任务和进度，未派和逾期置顶。对账输出发现缺口，当轮裁定或在锚写去向及下次必动时间。

## 三种场景与自动监督

| 场景 | 必需输入 | 结束条件 |
|---|---|---|
| `snapshot-patrol` | 全在途 `runId`、时间窗、读取入口 | 每单给判断与建议动作，在跑也可交 |
| `wait-terminal` | 精确对象、版本/SHA、终态与回读 | 唤醒后完成回读，二次超时记受阻 |
| `watch-window` | 起止时间、间隔、指标、命令与阈值 | 窗口完且采样齐，异常附裁定 |

自动监督重点核查五项：① **未答信号**（`challenge`/`decision` 超 10 分钟急报、超 15 分钟 `overdue`）；② **无进展打转**（`no-progress`，重复命令或活跃 60 分钟无新产物自动提醒，持续无进展安全停手交回）；③ **等待异常**（`after:`/`at:` 未到点算正常 `valid-wait`，到点未醒或超时算 `stale-wait`）；④ **死进程/孤儿**；⑤ **评审团建议**（`patrol --summary` 对活跃 ≥3h、累计 `challenge` ≥2 次或持续 `no-progress` 的非豁免单只提建议，交主线程按[评审团](review-panel.md)拍板）。用 `fleet watch patrol --record-reviews` 写回裁定避免重复查。

**逐单读挂起项（每轮必做）**：对 status 里每张非 running 的单（parked、blocked、waiting），都读它 `.asks` 里所有还没回复的条目（不只最后一条；`review` 类请求要派复核，`challenge`/`decision`/`resource` 要裁定）和最新的 `.yield`，不论问题是什么时候提的；凡是在等派单方回复（`who` 是派单主会话、ask 未答、yield 无 `resolvedAt`）的，当轮裁定并用 `fleet say … --ask <id>` 回复；blocked 或墙钟近 3 小时的，直接 `stop` 再 `amend` 续做，写明「不必等回复」。只扫最近 15 分钟新冒出来的 ask 会漏掉早先没答的问题。

## 席位信箱、Park 与长单换会话

- **信箱**：Claude hook 调 `fleet watch hook` 回传本席在途与未读（`fleet watch status|listen|ack`，库在 Mini `~/.agent-fleet/watch/mailbox.sqlite3`）；接班用原 `FLEET_LINE`。
- **Park**：外部等待先做独立事项，再 `fleet park --until <条件> --timeout <时限> --say <醒后首动作>`（长命令用 `fleet bg` 拿 `job:<id>`，Actions 用 `gh-run:<URL>@<SHA>`）；park 释放槽位并转单文件事件监听降频兜底（详见[运行态轮询与连接复用](operations.md#运行态轮询与连接复用)），二次超时记受阻。
- 服务作业可用 `fleet bg --ready-fd -- <命令>`：命令在自己的健康检查通过后向文件描述符 3 写入 `READY` 加换行（例如 `printf 'READY\n' >&3`），作业记为 done、`exitReason=ready-signal`，服务继续运行；就绪前命令退出则记为 failed。此状态证明就绪信号，不代表服务之后永久健康或命令退出成功；不要将 fd 3 暴露给不可信的子进程。
- **长单换会话与交班**：
  - **Codex 自动换会话**：活跃达 2.5h 或上下文达 160k tokens 时每 5 分钟提醒安全点 `fleet handoff`，自然结束或连提醒 3 次后进入无工具交接回合（写五项交接单并确认无进行中外部写入，再开新 `threadId`；阈值可用 `FLEET_HANDOFF_*` 调）。
  - **Claude / agy / Grok**：约 5 小时且日志/产物停更时发 `fleet say` 要求换班，执行者写 `.checkpoint.md` 后结束本轮，派单方据快照续跑，确需新会话用 `relaunch --new-session`（新名接班传 `--task-id` 归并）。
  - **主会话交班**：MacBook 运行 `node ~/.agent-fleet/runtime/current/agent-fleet/bin/fleet-handoff-check.mjs <本会话.jsonl> <状态文件>` 回溯用户原话与派单，结合 Mini 三表逐项核对候选缺口（变量命令、语义归属按 JSONL 行号人工核实；为避免秘密进入日志，脚本只列原话行号、不打印原文）；交班稿固定四节：方向锚原样、逐项状态、待处置单、回溯核对结果。缺口清完、两机盘点清理、接班确认后再撤旧会话定时。
