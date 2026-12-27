# 告警排查、认领与 PR 合入

仅 `project.json` 含 `alerts.products` 适用（授权见 `~/.agent-fleet/README.md`）。

1. **查、认领、关单**：Mini 跑 `fleet alerts ls`（24h 短恢复 `--recent-closed`，败记「未核实」），先办 `critical`、`outage` 与「被遗忘」（距开单或实质处理［复检/定因/修/发/退/关；闲聊认领自动评不算］满 30m［`critical`/`outage`］或 120m）。认领 `fleet alerts claim <id> --run <活单>`（须活进程+心跳）。关单 `fleet alerts close <id> --generation <代次> --sequence <Event sequence> --evidence "<回读证据>"`。
2. **PR 三步**（仅机器人单；产品/环境/代次缺矛盾或无目标只读说明）：`fleet-go triage-pr {review,merge,verify} <名> <PR> --head <SHA>`（独立仓 `--repo owner/repo`，多服务同传小写 `--service <名>`；缺登记停，基线变重审）——①`review` 只读复核→②`merge` 验复核+测+checks 后 squash 入登记分支→③`verify` 核基线与远端头，仅按回执 SHA/产物发。两轮不过换最简法加 `--simplified`；缺说明查脚本/CI/历史并在发后补；发后回读（涉钱核交易资金）恢复再关。**红线**：禁付费、删/直改生产数据、生产库迁移；撞线或拒做留 `triage:block-{payment,prod-delete,prod-data-write,prod-migration}` 交人工，禁换人绕过。
3. **状态**：未派查 `fleet alerts triage state`；`triage:hold` 暂停（揭掉恢复）；`needs-owner` 不挡复发（缺分支登记除外）；首次先验测试再 `triage enable-production`。
