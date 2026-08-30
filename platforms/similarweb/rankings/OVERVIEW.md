# Website Rankings（站点排名·万域榜）板块索引

host: sim.proxy.example.com，hash 路由。1 条路由已于 2026-08-29 双证人判决（explore 轮），判决书见
`backlink/SKILL.md` 的 `<similarweb-explore-capabilities>` 块；本地全文
`backlink/evidence/ground-truth/similarweb-explore-VERDICTS.md`（gitignore）。

## 已判决路由

| 路由 | hash 模板 | 形状 | 规模 | PAGE.md |
|---|---|---|---|---|
| 类目榜 | `markets/webmarketanalysis/mapping/<大类~子类>/<国>/1m?webSource=Total` | 3 小表 + 列主序 DIV 大榜 | 10,000 域 × 13 列 × 100 页，9 渠道 tab | ✅ `category-board/PAGE.md` |

## 待建 / 只记形状

| 路由 | 备注 |
|---|---|
| 行业选择器 `markets/webmarketanalysis/home` | 217 行业树（26 大类+子类），无表；`click --text` 会误落第一项，进类目一律深链 slug（选择器本身价值低，无独立证据目录，待补测） |

## 板块级要点

- 行业 slug 可读、可猜：`~` 分层级
  （如 `Computers_Electronics_and_Technology~Graphics_Multimedia_and_Web_Design`），猜测直达成功。
- **换国家必须走 UI**：深链改 999→840 被静默改写回 999；UI 换完的 URL 含 840 可复制。
- 主榜是列主序 DIV，**不产 cells**；`filledCells=40` 只来自旁边 Top movers 小表。
