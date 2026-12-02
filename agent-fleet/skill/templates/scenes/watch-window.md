---
{"description":"固定窗口内由 fleet-watch 取数，模型只裁定变化。","keywords":[],"auth":"review","action":"只读","acceptance":["窗口结束并取得每个间隔的事实行"]}
---
正文带齐起止时间（默认沿用项目观察时长）、间隔、基线口径、每个指标的 owner、取数命令和触发复核的数值（口径、判断与紧急例外见 `references/dispatch-discipline.md`「发布、灰度与开关止损闸门」）。沿用 fleet-watch 按间隔取数，仅越阈值或状态变化时裁定脚本给出的事实行；异常交主会话处理。本场景只读、不自行回退：遇紧急情况立即 `fleet signal --kind challenge`（附事实行）交主会话止损，其余触发按该节四点写好判断再交。
