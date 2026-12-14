# 告警自动分诊（next-space/alerts）

目的：告警单一出现或重开，就自动判断「有没有人在处理」「是不是刚部署引起的」，没人管就派一张 Apily Neon 单去现场核实并处理。规则的唯一来源是本页；执行者读的约定在 nextspace 的 alerts 场景（`.agent-fleet/scenes/alerts.md`），运维入口在 nextspace 的 `.rankup/infra/alerts.md`。

## 怎么被触发

- **事件触发（主路径）**：`next-space/alerts` 的 `.github/workflows/alert-triage.yml` 在 issue `opened`、`reopened`，或有人给单子打 `triage:run` 标签时，交给 Mini 上的自托管 runner（标签 `alert-triage-mini`，目录 `~/actions-runner-alerts`，launchd 服务 `actions.runner.next-space-alerts.macmini-alert-triage`），runner 只做一件事：`fleet alerts triage run <编号> --event <事件>`。runner 主动连 GitHub，不开入站端口。
- **兜底触发**：launchd `dev.yan.agent-fleet.alert-watch` 每 5 分钟跑一次 `fleet alerts triage watch --once --fallback`（每轮都是新进程，`fleet-deploy` 发新版后自动生效，不用重启）。每轮先读 GitHub 上 runner 的状态：runner 在线就整轮跳过（事件触发已经在管，状态文件里记 `fallback_skipped_at`）；runner 离线或状态读不到，才用条件请求（没变化时 GitHub 回 304，不耗额度）看新开、重开单和 `triage:run` 标签。两条路径调用同一个幂等命令，同时触发也只会处理一次。runner 曾因 Mini 走家庭路由器代理、令牌主机 `*.actions.githubusercontent.com` 落到不通的节点而长期离线；2026-12-14 起路由规则 `DOMAIN-SUFFIX,actions.githubusercontent.com,AI`（`home-rules` 的 `manual-rules.add`）把它转到 AI 组，runner 已在线。再离线时先查这条规则和 AI 组当前节点。
- 手动：`fleet alerts triage run N [--force] [--dry-run]`；给单子打 `triage:run` 标签等同手动触发（处理后标签自动去掉）。

## 判断顺序（每一步命中就停）

1. 不是 alert-hub 的告警单、已关闭、`synthetic/` 演练、标了 `needs-owner`：跳过。
2. 同一代告警（`Triage generation`）同一轮已处理过（单子上有 `<!-- alert-triage:taken:gen-<代>:t<轮> -->` 评论）：跳过。
3. 中枢已判「已恢复待观察」（`status:recovering`）且不是重开：不派单，留一句说明。
4. **有人在处理就让开**，先核对显式认领（标签 `handling:*` 且不是本机自动分诊自己打的、`triage:claimed`、单子已指派给人）。
5. **修复 PR 在途跳过（`triage:pr-open`）**：检查单子时间线的关联 PR（`cross-referenced`）与评论/正文中的 GitHub PR 链接：
   - 若存在仍处于 `open` 状态的关联修复 PR，且告警严重度低于 `critical`（不是 `critical` 或 `outage`）：不再派新分诊单，只在告警单上追加一条短评论（每代一次，记录关联 PR、累计发生次数与最近告警时间）。
   - 若关联修复 PR 已全部合并或关闭但告警仍复发：移除过期的 `triage:pr-open` 标签，照常派单（说明修复未生效或尚未上线），并在 brief 里附已关闭/合并的 PR 线索。
   - 若严重度已升至 `critical`（或 `outage`）：照常派单（保留仍在途的 `triage:pr-open`），并在 brief 里提醒优先核实线上影响与现有 PR。
   - 若标了 `triage:pr-open` 但查不到任何开放 PR（或 `--force` 强制运行）：照常派单。
6. **软认领让开**：在途 fleet 单的 brief 里写了 `alerts#N`；30 分钟内更新过的报告里写了 `alerts#N`；30 分钟内有非机器人账号留言（`triage:run` 显式触发忽略这些软信号）。让开时只在单子上留一句（每代一次），对方的标记消失后自动重新评估。
7. **同一告警编码 30 分钟内只派一单**（编码取检查名里的 `FU-2102` 这类前缀，没有前缀就用整个检查名）。
8. **并发上限 3**：自动分诊同时在跑的单达到 3 个，新单打 `triage:queued` 排队。
9. **刚部署？** 同一产品同一环境、**同一相关服务** 60 分钟内有部署，综合三类信号判定：
   - **集群滚动发布（只读 kubectl）**：FlowUs 查 `fu.yaml` 的 `online`（生产）/ `staging` / `test` 命名空间，Buildin 查 `bin.yaml` 的 `buildin`+`online`（生产）/ `staging` / `test` 命名空间，过滤掉 0/0 休眠副本，并记录容器镜像 digest。（团队脚本发布绕过 Jenkins Job，不生成 `build.xml`，Jenkins `:8080` 需登录且须经跳板/SSM，因此不查 Jenkins，直接以 K8s ReplicaSet 为权威发布记录。）
   - **告警 → 服务映射**：按检查码和诊断内容映射到规范服务名（例如 `queue-guard/search_poll_lag` → `fe-api`/`fe-api-tasks`，`queue-guard/rocketmq_consumer_lag` → `history`/`java-biz-space-server`/`fe-api`，容器/XXL-JOB 告警从诊断提取具体服务，非应用发布类设施告警如构建机磁盘/`kind=guard_action` 不归因到普通应用部署单）。
   - **fleet 部署单识别**：识别运行中、已 park 等待或刚结束且持有 `deploy-*` 授权的单；按仓库范围（如 `nextspace` / `api-platform` / `kollab`，排除 `yan-skills` 工具仓）和 brief 的 `部署目标:` 行提取产品与服务（剥离本地路径，避免 `/Users/.../PROJECT/fu/nextspace` 误命中 FlowUs）；按任务名去重旧失败棒；关联 `~/.agent-fleet/runs/job-*.job.json` 里 60 分钟内同环境的发布日志（digest / workload 与 K8s ReplicaSet 精确对齐）。
   - 只有唯一可信归属单且仍在运行/park 中：打 `triage:deploy-related` 和 `handling:<部署单名>`，用 `fleet say` 把告警转给它（park 中的单会被唤醒），不另起修复单；部署单若判断不是它引起的，换上 `triage:deploy-ruled-out` 并加 `triage:run`，自动分诊改走正常处理。部署单已结束不发幽灵邮件，直接改派分诊单并把部署线索写进 brief。只有集群里有发布、没有对应 fleet 部署单（同事走流水线发的）：照常派分诊单，brief 里带发布线索。
10. 以上都没命中：先打 `handling:alert<编号>-<编码>-<时分>` 与 `triage:claimed`，回读确认没被抢，再 `fleet-go new … --to gemini --model apily-neon --xhigh --no-wait` 派一张分诊单，评论一句说明。

## 分诊单能做什么（写进 brief）

1. 直接做：现场只读核实；评论；加 `false-positive`；有实测证据的误报、已恢复、重复单用 `fleet alerts close` 关单。
2. 要改代码、阈值、告警口径：功能分支加 PR，正文写 `Refs next-space/alerts#N`，请独立复核，然后停在 PR，打 `triage:pr-open`。测试、预发、生产发布不在授权内，由主会话另派带部署授权的单。
3. 涉及钱、删数据、生产库删行、权限、花钱：只读定因，评论结论，打 `needs-owner`，不动手。
4. 同一张告警的分诊单失败（`failed` 或 `stopped`）两次就停手，打 `needs-owner`。失败后会在 30 分钟后重派一次。

## 告警分两层（用户 2026-12-14 定）

- 飞书卡片只给人看，只推严重的（整体不可用、影响用户的 critical、数据库磁盘 ≥95% 这类紧急线）；`next-space/alerts` 的 issue 是完整数据层，所有异常都进，info 和 warning 也建单，用 `severity:*`、`product:*`、`env:*` 标签区分。
- 自动分诊和 15 分钟巡检只读 issue 层，不读飞书卡片。所以自动分诊对所有严重度的新单、重开单一视同仁地走判断顺序；区别只在 brief：它会带上严重度，info 和非生产的 warning 走轻量处理（只读确认还在不在发生，已恢复或噪声带证据关单，不为它们开 PR，除非根因是告警口径或发送端写错了）。
- 发送端不自己按严重度丢事件，不绕开 hub 直发飞书（唯一例外：hub 自身挂了时的 `alert_platform_heartbeat.py`）；影响用户的异常必须报 critical。

## 认领约定（主会话和所有任务都要守）

处理告警前给单子打 `handling:<你的单名>`，做完去掉。`fleet alerts claim N --run 单名` 会一次完成：状态改调查中、指派、打 `handling:<单名>`、写「负责单」评论；`fleet alerts close` 关单时会去掉 `handling:*` 和 `triage:claimed`。标签名最多 50 个字符，单名过长会被截断。

## 状态与排障

- 状态文件 `~/.agent-fleet/alerts/triage-state.json`（派单记录、每张单的跟踪状态、ETag），锁 `triage.lock`；`fleet alerts triage state` 查看。
- runner 日志 `~/Library/Logs/actions.runner.next-space-alerts.macmini-alert-triage/`；watcher 日志 `~/.agent-fleet/alerts/watch.log`。
- 标签：`fleet alerts triage labels` 创建 `triage:*` 与 `needs-owner`；`handling:*` 在认领时按需创建。
- 坑：Actions runner 每个 job 结束都会「Cleaning up orphan processes」，杀掉所有带 `RUNNER_TRACKING_ID` 环境变量的进程。事件触发路径派出的分诊单曾因此在 job 结束的瞬间被杀（派单 3 秒后 `failed`）。`fleet_dispatch` 现在用去掉该变量的环境启动 `fleet-go new`；以后在这条路径里再起任何要比 job 活得久的进程，都要这样做。
