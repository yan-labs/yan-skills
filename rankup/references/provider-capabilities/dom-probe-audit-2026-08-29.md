# DOM 探针作废结论（2026-08-29）

> 本页总结 2026-08-29 Semrush DOM 探针复核后的现行硬规则；详细逐路由原始观测归档在 [`../../data/provider-capabilities.json`](../../data/provider-capabilities.json)（`perRouteFindings.routes`）。

## 发生了什么

1. **浅层 DOM 对 shadow DOM 失明**：Semrush 把外壳与报表挂件放在 44 个 shadow root 里，普通 `innerText` 和 `querySelectorAll` 读不到内容；已知有 850 格数据的 `top-pages` 曾被浅层探针读成 `tables:0, innerText:59`，导致 9 条 `no-table-structural` 判定全部作废（`voided-blind-probe`）、10 条 `data` 需按穿透探针复核。
2. **`exportBtns` 与 `chartHydrated` 已退役**：`exportBtns` 命中的是导航壳里的按钮，`chartHydrated` 同页读数不稳定；两者不再参与就绪判定。
3. **非授权基址会静默跳销售页**：`www.semrush.com/analytics/traffic/...` 不报错，先跳营销页再落到别的域名（如 `mmradar.gg`），必须只用平台配置里的唯一授权基址。

## 分类前的三条硬闸门（任一不满足 ⇒ 输出 `inconclusive`，绝不报 `no-table` 或 `empty`）

1. **落地 URL 路径 == 请求的路由**（防静默跳到销售页）。
2. **页头显示的域名 == 请求目标**（防串到别的域名）。
3. **穿透 shadow DOM 后报表区有正向内容**（非空单元格、值形数字或页面自渲染空态；字符数地板仅作兜底）。

- 读数必须走穿透遍历（见 `backlink/scripts/lib-deep-dom.mjs` 与 `lib-report-readiness.mjs`），且判据全文归口 backlink Skill 的 `readiness-must-bind-to-this-query`。
- 隐藏标签页不触发水合，滚动容器也未必是 `window`；分段滚动能力默认关闭，按实测开启。
