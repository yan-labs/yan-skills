# 告警排查、认领与 PR 合入

仅项目 `.agent-fleet/project.json` 登记了 `alerts.products` 时查告警。常设授权边界见 `~/.agent-fleet/README.md`「原则」。

## 1. 查告警
- Mini 跑 `fleet alerts ls` 查 `next-space/alerts` 未关单（近 24 小时短时恢复加 `--recent-closed`，脚本读加 `--json`），读取失败记「未核实」。
- 先看置顶 `critical`、`outage` 和「被遗忘」（距开单或上次实质处理，`critical`/`outage` 满 30 分钟、其他满 120 分钟，可用 `--forgotten-minutes` 覆盖）。仅复检、定因、修复、发布、回滚、关单算实质处理；闲聊、认领留言和自动评论不算。

## 2. 认领与关单
- 认领：`fleet alerts claim <编号> --run <在线单名或运行编号>`。认领方得是真在跑的单（有活进程和新鲜心跳），自动分诊才会让开；只有指派、标签或评论不算认领。
- 关单前记下告警中枢管理区的代次和 `Event sequence`，确认恢复后运行：
  `fleet alerts close <编号> --generation <代次> --sequence <序号> --evidence "<回读证据>"`
  写入前会复读代次和序号，有新触发即保留开单重评，防误关复发告警。

## 3. 告警 PR 复核与合入
- 只处理告警中枢机器人发的单；产品、环境、代次缺失矛盾或找不到发布目标时保持只读并说明原因。
- 开 PR 后三步走：
  1. `fleet-go triage-pr review`：按候选提交和发布分支基线派独立只读复核。
  2. `fleet-go triage-pr merge`：核验复核、定向测试和 GitHub 检查，squash 到登记的发布分支。子模块或独立仓传 `--repo owner/repo`，有服务映射三步传同一 `--service`（全小写，按部署证据）；缺登记即停，基线变则重审。
  3. `fleet-go triage-pr verify`：核实际合入基线与远端头，只按回执合入 SHA 或其产物发布。
- 连续两次不放行就换最简方案，重测并带 `--simplified` 独立复核。缺发布说明时从脚本、CI 和历史发布核实，发成后补文档。发布后回读信号，涉钱/计费改动核对受影响交易与资金影响，确认恢复再关单。
- **红线**：自动分诊绝不付费、不删或直接改生产数据、不做生产库迁移；遇此类动作或安全拒绝，留阻断标签交人工，不换人绕过。

## 4. 标签、没自动派单和启用备忘
- 告警没被自动派单：先跑 `fleet alerts triage state` 看派单状态，再看下面的阻断标签。程序每轮最多试 3 次，同一告警 24 小时内失败满 3 次会暂停，等修复 PR 合并或窗口过后自动恢复。
- `triage:block-payment` / `block-prod-delete` / `block-prod-data-write` / `block-prod-migration` 阻止自动重派；`triage:hold` 暂停自动派单（不影响严重通知），揭掉恢复；`needs-owner` 不挡复发（缺发布分支登记除外）。
- 首次启用/排查：Mini 用 launchd 每 5 分钟跑 `fleet alerts triage watch --once --fallback`（模板 `agent-fleet/launchd/dev.agent-fleet.alert-watch.plist`，与 GitHub Actions 共锁，日志 `~/.agent-fleet/alerts/watch.log`）；先验测试目标，再 `fleet alerts triage enable-production`。
