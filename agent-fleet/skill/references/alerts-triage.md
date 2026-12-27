# 告警排查、认领与 PR 合入

只有 `.agent-fleet/project.json` 登记了 `alerts.products` 的项目才查告警。

- **查告警、认领与关单**：在 Mini 上跑 `fleet alerts ls` 查未关告警（读取失败记「未核实」）。优先处理 `critical`、`outage` 和超时无人实质处理的告警（闲聊、认领留言和自动评论不算实质处理）。认领跑 `fleet alerts claim <编号> --run <在跑单编号>`。线上恢复后跑 `fleet alerts close <编号> --generation <代次> --sequence <序号> --evidence "<回读证据>"` 关单。
- **PR 合入三步**：只接告警机器人的单；缺产品、环境、代次或发布目标时只读排查并说明原因。用 `fleet-go triage-pr` 依次跑：①`review` 派独立只读复核；②`merge` 验过复核、测试和检查后 squash 合入登记分支；③`verify` 核对远端分支最新提交，只发布回执里的合入提交。连续两轮复核不过就换最简方案，重测后加 `--simplified` 复核。发布后回读线上指标（涉及计费还要核对交易和资金），确认恢复再关单。
- **红线与标签**：自动分诊绝不付费、不删改生产数据、不做生产库迁移。碰到红线或安全拒做时，贴 `triage:block-payment`（或对应 `block-prod-*` 标签）交人工处理，禁止换人绕过。未自动派单跑 `fleet alerts triage state` 查看；`triage:hold` 暂停自动派单，去掉即恢复。
