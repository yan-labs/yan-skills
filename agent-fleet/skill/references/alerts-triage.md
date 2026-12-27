# 告警排查、认领与 PR 合入

仅 `.agent-fleet/project.json` 登记了 `alerts.products` 的项目查告警。

- **查告警、认领与关单**：Mini 跑 `fleet alerts ls`（查 24 小时短时恢复加 `--recent-closed`，失败记「未核实」）。优先办 `critical`、`outage` 和「被遗忘」（`critical` 和 `outage` 满 30 分钟无实质处理、其余满 120 分钟；闲聊、认领和自动评论不算实质处理）。认领跑 `fleet alerts claim <编号> --run <在跑单>`（须有活进程和心跳）。恢复后跑 `fleet alerts close <编号> --generation <代次> --sequence <Event sequence> --evidence "<回读证据>"` 关单。
- **PR 合入三步**（只接机器人单；产品、环境、代次缺失矛盾或无发布目标时只读说明）：独立仓加 `--repo`，多服务三步传同一小写 `--service`，用 `fleet-go triage-pr` 依次跑：①`review` 派只读复核；②`merge` 验过复核、测试和检查后 squash 入登记分支；③`verify` 核远端头，只按回执合入 SHA 或其产物发布。两轮不过换最简方案加 `--simplified` 复核；缺发布说明查脚本和 CI 并在发后补齐；发后回读（涉钱核交易与资金）恢复再关。
- **红线与标签**：自动分诊绝不付费、不删改生产数据、不做生产库迁移；撞线或拒做时贴 `triage:block-payment`（或 `block-prod-delete`、`block-prod-data-write`、`block-prod-migration`）阻断重派交人工，不换人绕过。未派单查 `fleet alerts triage state`；`triage:hold` 暂停派单，揭掉即恢复。
