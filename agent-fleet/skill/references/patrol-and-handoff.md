# 监督、巡检与换班

启动即登记 `runId` 与 owner。会话巡检按 `~/.agent-fleet/README.md`「巡检」挂一次，空清单时撤销。

## 三种场景

| 场景 | 必需输入 | 结束条件 |
|---|---|---|
| `snapshot-patrol` 快照巡检 | runId、时间窗、每单读取入口 | 每单给出判断与建议动作，仍在跑也可交付 |
| `wait-terminal` 等终态 | 精确对象、版本/提交、终态与回读要求 | 唤醒后完成回读，二次超时按外部受阻交回 |
| `watch-window` 窗口值守 | 起止时间、间隔、指标、取数命令和阈值 | 窗口结束且有完整采样事实，异常附裁定 |

## 巡检重点与自动监督

运行 `fleet-go patrol --summary`，优先抓四类真异常：

1. **未答信号（`[CHALLENGE]` 置顶）**：异议 `challenge` 与 `decision` 超过 10 分钟未答立即报主会话；超过 15 分钟记 `overdue`。
2. **无进展打转（`no-progress`）**：所有执行者均受覆盖（Codex 由内建 `supervision` 监控；Claude、Grok、`agy` 由 `detach` 的外部监督监控日志、产物和工作区 git 变化）。连续重复命令或活跃 60 分钟无新输出/产物时自动发 inbox 提醒，持续无进展按安全边界停止并留交接或转主会话。
3. **等待异常（`stale-wait`）**：`after:` / `at:`（及包含它们的 `all:`/`any:`）在未到约定时间前属正常 `valid-wait`，不误报；到点未醒或其他等待超时未动才判 `stale-wait`。
4. **死进程 / 孤儿（`dead` / `orphan`）**：核对真实终态与创建方。

巡检简报用自然短句逐单写清现象、证据和建议动作（不动 / 插话纠正 / 要求换会话 / 停止 / 交主会话），不再使用 8 列管道符表；用 `fleet watch patrol --record-reviews` 写回裁定并绑定证据摘要，证据未变不重复复查。

## 席位监听与信箱

Claude 的 `SessionStart` 和 `UserPromptSubmit` hook 调用 `fleet watch hook` 回传本席在途、未读及确认命令（子任务不领取指挥席）。席位格式通常为「仓库#派单会话」，接班用原 `FLEET_LINE` 沿用席位。`fleet watch status` 查未读，`fleet watch listen` 监听，`fleet watch ack <eventId>` 确认。信箱位于 Mini `~/.agent-fleet/watch/mailbox.sqlite3`。

## Park 等待

本单触发的外部等待先做独立事项，再执行 `fleet park --until <条件> --timeout <时限> --say <醒后首动作>`（长命令用 `fleet bg` 获取 `job:<id>`，Actions 用 `gh-run:<URL>@<完整 SHA>`）。`park` 会释放执行槽；首次超时核对对象后再等一窗，二次超时记受阻。

## 长单安全换会话与交班

- **Runtime 自动安全换会话**：Codex 活跃时长（不含 park/排队）达 **2.5 小时**或上下文达 **160k tokens** 时，runner 自动 steer 提醒在安全点执行 `fleet handoff`；若当前回合结束仍需续做，runner 会进入无工具交接回合，要求给出五项交接（现状与证据、已定决策、坑与勿重做、剩余目标、下一步）并确认「安全点：无进行中的外部写入」，随后归档旧线程、开启全新 `threadId` 带着原锚与交接单继续。若当前有进行中的外部写入或交接不完整，runner 安全停下交派单方，绝不盲目重复外部写入。
- **主会话交班**：核实真实在途 `runId`、完成两机盘点清理（详见 `~/.agent-fleet/README.md`「交班」）、将接班所需方向与在途状态交给新会话；接班确认后旧会话撤销定时与等待再归档。
