# 告警自动分诊
runner 跑 `fleet alerts triage run <N>`（清 `RUNNER_TRACKING_ID`）；兜底每 5m `watch --once --fallback`。
跳过：非告警/已关/演练/`needs-owner`→同代已处→`recovering`→认领→非 critical 开放 PR→30m 软认领/同码→并发 3→60m 同服务部署转交→派分诊。
飞书推严重项，issue 全量；`fleet alerts claim|close`。
