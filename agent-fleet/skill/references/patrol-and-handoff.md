# 监督、巡检与换班

启动即登记 `runId` 与 owner。会话巡检有在途单就必须挂，固定每 15 分钟一次，用 CronCreate `7,22,37,52 * * * *`，提示词以「【15 分钟巡检】」开头。已挂不重复，7 天到期仍有在途单就续挂；全局空清单时用 CronDelete 撤销，不用 scheduled-tasks。

## 快照巡检分工

挂载仍在会话内：只有会话内的定时才能把主会话叫醒去裁定，Mini 上的定时作业做不到这一点，所以不改成 fleet 定时作业。每一轮主会话派一张快照巡检单，自己只读它的一两句摘要。

- **怎么派**：`fleet-go new patrol-<时刻> --scene snapshot-patrol --body -`（正文带时间窗和在途 runId 清单），省略 `--to` 自动选 **Gemini Neon → Gemini（agy）→ Claude Sonnet，不派 GPT**。
- **带着许愿去盯**：除了看有没有卡住，还对照每条线 brief 里的许愿目标看基线测了没有、实测到哪、偏没偏方向。巡检自己的目标是停滞从出现到被处理不超过 15 分钟、等待浪费趋近 0、汇报一两句讲清。
- **分工**：停滞催办、按已有裁定续做、清残留进程、记状态行由巡检自己做；未答的 `[CHALLENGE]`、方向变更、授权边界问题升级给主会话，由主会话裁定，巡检不拍板。
- **产出**：往项目状态文件（项目 `.agent-fleet/patrol-status.md`，没有项目层就写全局）追加一行，再回一两句摘要，第一句以「需要裁定：」或「无需裁定：」开头。主会话只在「需要裁定」时展开处理。
- **切换**：主会话的定时提示词从「自己查全线路」改成「派快照巡检单并读摘要」即可生效；巡检候选都不可用的那一轮退回主会话自己查。

## 三种场景

| 场景 | 必需输入 | 结束条件 |
|---|---|---|
| `snapshot-patrol` 快照巡检 | 全部在途 runId、时间窗、每单读取入口 | 每单给出判断与建议动作，仍在跑也可交付 |
| `wait-terminal` 等终态 | 精确对象、版本/提交、终态与回读要求 | 唤醒后完成回读，二次超时按外部受阻交回 |
| `watch-window` 窗口值守 | 起止时间、间隔、指标、取数命令和阈值 | 窗口结束且有完整采样事实，异常附裁定 |

## 巡检重点与自动监督

每轮先用 `fleet status --running` 枚举全部线路（不限当前会话），再用 `fleet-go patrol --summary` 核查异常；需要取证时派快照巡检单（Neon 或 Claude，不派 GPT）。除答 ask 外，逐线路查看总管和子单的最近动作、park 条件及在跑作业。总管与子单均超过 15 分钟无新动作、全员 parked 且无在跑作业时，当场定位卡点、催办或派单；有效外部等待须核实，不盲目打断。总管结束而线路未完成时，从 checkpoint 起下一棒。

技术或方案决策当轮交 Neon（或 Neon 加 Fable/Opus，不让 GPT 做决策，见[执行者与选人](executors.md#选执行者)）判断后由主会话裁定，不拖至下一轮。每轮向用户及时汇报：有变化用一两句话说清完成、卡住和待定事项，无变化一句带过。

自动监督的独立阈值不替代上述会话巡检，重点核查：

1. **未答信号（`[CHALLENGE]` 置顶）**：异议 `challenge` 与 `decision` 超过 10 分钟未答立即报主会话；超过 15 分钟记 `overdue`。
2. **无进展打转（`no-progress`）**：所有执行者均受覆盖（Codex 由内建 `supervision` 监控；Claude、Grok、`agy` 由 `detach` 的外部监督监控日志、产物和工作区 git 变化）。连续重复命令或活跃 60 分钟无新输出/产物时自动发 inbox 提醒，持续无进展按安全边界停止并留交接或转主会话。
3. **等待异常（`stale-wait`）**：`after:` / `at:`（及包含它们的 `all:`/`any:`）在未到约定时间前属正常 `valid-wait`，不误报；到点未醒或其他等待超时未动才判 `stale-wait`。
4. **死进程 / 孤儿（`dead` / `orphan`）**：核对真实终态与创建方。
5. **评审团触发提示（只建议、不代决）**：`fleet-go patrol --summary` 会对单轮活跃 ≥3 小时、累计 `challenge` ≥2 次或持续 `no-progress` 的非豁免单附带 `建议开评审团` 提示；巡检同时核对重派/换班、复核打回与范围膨胀，命中 [评审团触发条件](review-panel.md#触发条件) 时写明证据交主会话拍板，不代主线程拉起评审团。

巡检简报用自然短句逐单写清现象、证据和建议动作（不动 / 插话纠正 / 要求换班 / 建议开评审团 / 停止 / 交主会话），不再使用 8 列管道符表；用 `fleet watch patrol --record-reviews` 写回裁定并绑定证据摘要，证据未变不重复复查。

## 席位监听与信箱

Claude 的 `SessionStart` 和 `UserPromptSubmit` hook 调用 `fleet watch hook` 回传本席在途、未读及确认命令（子任务不领取指挥席）。席位格式通常为「仓库#派单会话」，接班用原 `FLEET_LINE` 沿用席位。`fleet watch status` 查未读，`fleet watch listen` 监听，`fleet watch ack <eventId>` 确认。信箱位于 Mini `~/.agent-fleet/watch/mailbox.sqlite3`。

## Park 等待

本单触发的外部等待先做独立事项，再执行 `fleet park --until <条件> --timeout <时限> --say <醒后首动作>`（长命令用 `fleet bg` 获取 `job:<id>`，Actions 用 `gh-run:<URL>@<完整 SHA>`）。`park` 会释放执行槽；首次超时核对对象后再等一窗，二次超时记受阻。

## 长单安全换会话与交班

- **Codex 由 Runtime 自动安全换会话**：活跃时长（不含 park/排队）达 2.5 小时或上下文达 160k tokens 时，runner 每 5 分钟 steer 一次，请执行者在安全点 `fleet handoff`。回合自然结束且仍需续做时，或连续三次提醒仍没交接时（runner 在两次工具调用之间中断回合），进入无工具的交接回合：执行者写五项交接（现状与证据、已定决策、坑与勿重做、剩余目标、下一步）并确认「安全点：无进行中的外部写入」，runner 归档旧线程、开全新 `threadId` 带原锚与交接单继续。交接不完整或仍有进行中的外部写入时不换会话，先回原会话收尾、稍后再交接；连续三次仍不行才停下交派单方。阈值可用 `FLEET_HANDOFF_ACTIVE_MS`、`FLEET_HANDOFF_TOKENS`、`FLEET_HANDOFF_REMIND_MS` 调整。
- **其他执行者（Claude、Gemini `agy`、Grok）**：没有 Runtime 换会话，巡检发现约 5 小时且日志、报告、进度都停更时，用 `fleet say` 发「换班」要求；brief 的 safety-guard 已写明执行者收到后把接力快照写到 `<报告名>.checkpoint.md`、结论首行写「巡检换班，快照在…」再结束本轮，派单方据快照 relaunch（若另起新名接班，给 `fleet-go new` 传 `--task-id <原单 task_id>` 以归并到同一任务）。
- **主会话交班**：核实真实在途 `runId`、完成两机盘点清理（详见 `~/.agent-fleet/README.md`「交班」）、将接班所需方向与在途状态交给新会话；接班确认后旧会话撤销定时与等待再归档。
