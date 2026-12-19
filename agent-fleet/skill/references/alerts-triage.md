# 告警自动分诊

- 巡检用 `fleet alerts ls` 读 `next-space/alerts` 的全部未关单。加 `--recent-closed` 纳入最近 24 小时内开单且已关闭的告警，加 `--json` 供脚本读取。默认距这轮开单或最近实质处理满 30 分钟（critical/outage）或 120 分钟（其他）标被遗忘，可用 `--forgotten-minutes` 覆盖。放置时长从首次开单或最近一次重开算起。重开次数来自 GitHub 时间线，重复触发次数是中枢的累计触发数减首次。实质处理按现场复检、定因、修复、发布、回滚和关单等有动作的记录判定。闲聊、认领留言和自动分诊评论不计入。
- `fleet alerts claim N --run <在线单名或运行编号>` 把告警绑定到 Fleet 认领方，`fleet alerts close` 关单并清理标签。自动分诊在「在线的 Fleet 单明确以该告警为目标」或「`handling:` 标签可唯一对应在线 Fleet 单」时让开。认领方需有可验证的进程，托管单还需有新鲜心跳。仅有指派、认领标签、报告或评论不能确认在线。
- GitHub Actions 处理告警开单、重开、显式重评与关闭回读。Mini 用 launchd 每五分钟执行 `fleet alerts triage watch --once --fallback`。Actions 在线时它补跑到期重评，离线时也检查新告警和新一轮复发。模板在 `agent-fleet/launchd/dev.agent-fleet.alert-watch.plist`，将路径占位符替换为 Mini 用户主目录后装入 LaunchAgents。用 `launchctl list` 和 `~/.agent-fleet/alerts/watch.log` 核对加载与运行时间。
- 先让开可验证的在线认领方，并发最多三张。同类告警跨单去重三十分钟。已有修复 PR 的开单继续推进该 PR。仅 `triage:block-payment` 或 `triage:block-prod-delete` 标记的待裁定动作阻止重派。旧 `needs-owner` 本身不挡复发。安全拒绝保留，并停止自动换人继续同一告警。
- 只处理告警中枢机器人发布的告警。按目录登记中的产品、环境和项目发布目标精确授权。找不到对应目标时只读核对并在告警上写明原因。定因、开 PR、测试、独立只读复核最终提交，通过后 squash 合入并按项目流程发布。缺说明时从脚本、CI 和历史发布核实，成功后补文档。作者修完再复核，连续两次不放行就换最简方案，重新测试并独立复核。
- 按项目授权处理计费代码、库结构和最小权限，涉及库结构先备份并验证可恢复。发布后回读信号，涉钱告警核对资金影响，确认恢复后带证据关单。仍开放的告警自动换执行者续做。备用订阅不可用时用现有订阅开独立新会话。每轮告警最多三次。三次后留卡点，新的告警代次重新计数。授权边界见 `~/.agent-fleet/README.md`「原则」。
