# 告警自动分诊
runner 跑 `fleet alerts triage run <N>`（清 `RUNNER_TRACKING_ID`）；兜底每 5m `watch --once --fallback`。
跳过：非告警/已关/演练/`needs-owner`→同代已处→`recovering`→认领→非 critical 仍 open 的 `triage:pr-open`（PR 已合入/部署或关闭即摘标签重评）→30m 软认领/同码→并发 3→60m 同服务部署转交（分诊单仅认有实跑 deploy job 者且排除同告警自身）→派分诊。
派单按告警环境授 `deploy-test`/`deploy-prod` 与 `--deploy-target`：改代码走「开 PR → 另起只读复核 → 测绿 → squash 合入 → 按项目 `AGENTS.md`/`.rankup` 发布到告警环境 → 回读恢复关单」（缺发布说明停在 PR 打 `triage:pr-open`；复核不放行或发布失败打 `needs-owner`）。常设授权与窄名单唯一真源见 `~/.agent-fleet/README.md`「原则」。
飞书推严重项，issue 全量；`fleet alerts claim|close`。
