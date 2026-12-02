---
{"description":"固定窗口内由 fleet-watch 取数，模型只裁定变化。","keywords":[],"auth":"review","action":"只读","acceptance":["窗口结束并取得每个间隔的事实行"]}
---
正文带齐起止时间（默认沿用项目观察时长）、间隔、基线口径、每个指标的 owner、取数命令和分类阈值（硬止损 / 软指标绝对数下限与基线倍率）。沿用 fleet-watch 按间隔取数，滚动发布期单列不判，稳定窗从全部 Pod Ready 起算；仅命中硬止损或软指标达双门槛后先归因再裁定，归因不清发 `fleet signal --kind challenge` 交主会话（详规见 `references/dispatch-discipline.md`）。
