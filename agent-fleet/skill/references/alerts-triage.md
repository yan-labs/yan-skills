# 告警自动分诊

- 巡检用 `fleet alerts ls` 读 `next-space/alerts` 的全部未关单。加 `--recent-closed` 纳入最近 24 小时内开单且已关闭的告警，加 `--json` 供脚本读取。默认距这轮开单或最近实质处理满 30 分钟（critical/outage）或 120 分钟（其他）标被遗忘，可用 `--forgotten-minutes` 覆盖。放置时长从首次开单或最近一次重开算起。重开次数来自 GitHub 时间线，重复触发次数是中枢的累计触发数减首次。实质处理按现场复检、定因、修复、发布、回滚和关单等有动作的记录判定。闲聊、认领留言和自动分诊评论不计入。
- `fleet alerts claim N --run <在线单名或运行编号>` 把告警绑定到 Fleet 认领方，`fleet alerts close` 关单并清理标签。自动分诊在「在线的 Fleet 单明确以该告警为目标」或「`handling:` 标签可唯一对应在线 Fleet 单」时让开。认领方需有可验证的进程，托管单还需有新鲜心跳。仅有指派、认领标签、报告或评论不能确认在线。
- Actions runner 清 `RUNNER_TRACKING_ID` 后跑 `fleet alerts triage run <N>`。Mini 每 5 分钟跑 `fleet alerts triage watch --once --fallback`。Actions 在线时 Mini 补跑到期重评，失联认领回到待处理。Actions 离线时 Mini 也检查开单和重开。
- 分诊依次检查非告警、已关、演练、`needs-owner`、已处理、恢复观察、在线认领、非 critical 的在途修复 PR、30 分钟同码去重及并发上限 3。已合并或关闭的修复 PR 重评。近 60 分钟的同服务部署可转给在线部署单，自动分诊单还须有实跑的部署作业，并排除同一告警自身。
- 按告警环境派 `deploy-test` 或 `deploy-prod` 并指定 `--deploy-target`。代码变更经 PR、独立只读复核和测试放行后 squash，按项目 `AGENTS.md` / `.rankup` 发布到告警环境，回读恢复后关单。缺发布说明时停在 PR 并标 `triage:pr-open`。复核未放行或发布失败时标 `needs-owner`。常设授权和窄名单见 `~/.agent-fleet/README.md`「原则」。飞书只推严重项，告警单保留全量。
