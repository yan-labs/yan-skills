# Similarweb 能力明细

> 配套 [`provider-capabilities.md`](../provider-capabilities.md)（主文件含「三、Similarweb」计数与通用红线）；改本页同步 [`../../data/provider-capabilities.json`](../../data/provider-capabilities.json)。

## 23 个模块速查 + 5 个独立付费产品

| 模块 | 页数 | 一句话 | 状态 |
|---|---|---|---|
| **网站分析** | 15 | 输域名扒流量、渠道、人群、受众 | 核心 |
| **广告主活动** | 16 | 广告投放站点与素材 | 页面最多 |
| **关键词研究** | 15 | 词根扩词、SERP、搜索竞品、排名分布 | 核心 |
| **排名跟踪器** | 11 | 盯排名与品牌词（少数「追」层） | 需选项目 |
| **外链 / AI 搜索情报 / 发布方分析** | 11 | 外链表、AI 流量/可见度、发布商 | AI 品牌可见性常名额满 |
| **市场研究 / 站点排名 / 监测保护** | 5 | 需求分析（免配置读主题量）、行业榜单 | 有用 |
| **数据看板 / 体检 / 推荐建议** | 4 | 触发建看板或写任务 | 按红线不用 |
| **网站区段 / 高级版功能** | 2 | 主内容区为 0（区段为未建空态；高级版功能为 `route-exists-content-empty`） | 仅空态 |

- **5 个独立付费产品**（位于各报表页页脚「选择解决方案」，不在当前订阅内，不点击防触发购买）：Data Studio、应用情报、销售人员情报、零售情报、库存情报。
- **已停用功能**：「变现-广告商」与「变现-广告网络」已于 2025-12-01 停用迁往整合版发布商概览，别建脚本。
- **转化分析不是空壳**：功能完整，只是当前账号未建自定义组而处于等待输入空态。

## 实测操作要点与防坑

- **SPA 深链必须走页内导航**：`opencli open "<带 hash 的深链>"` 会把 SPA 启成空壳；一律先 `launchTool()` 落到工具 origin，再用 `gotoInTool()`（页内改 `location.href`）导航并等待 20–22 秒（见 `backlink/scripts/lib-tools-share.mjs`）。
- **未知路由静默重定向（只制造假阳性）**：Similarweb 对未知路由不报 404，会静默跳到 `#/digitalsuite/ai-brand-visibility/home`（永远有内容）。**探测任何功能存在前必须核对落地 `location.hash` 与请求路由一致**，hash 变了 = 路由不存在，内容再满也不算数。真实面板首页是 `#/activation/home`。
- **隐藏标签页水合实测**：正面对照实测 Similarweb 首页及三类重表格页（关键词研究 `website-keyword-v2`、反向链接 `backlinks/table/999`、站点排名 `mapping/...`）在 `hidden` 下照常完整水合（与 Semrush .Trends 不同）；因此在 Similarweb 上读到空不能靠 hidden 免责。但表格仍存在「`tables=1, rows=0` → 下一秒满 100 行」的水合瞬态，不能早停判空。
- **轮询与标签页模式**：一旦建时用 `--window foreground`，`visibilityState` 会锁在 `visible`（rAF 照跑）；需要诚实 `hidden` 样本时须用新建 `background` 会话；并发抢焦点时 `visible` 脉冲仅约 3 秒，需用 600–700ms 间隔轮询。
- **常用路由补录**：反向链接表 `#/digitalsuite/acquisition/backlinks/table/999/?duration=…&key=<域名>`；站点排名入口 `#/digitalsuite/markets/webmarketanalysis/mapping/<行业>/999/<窗口>`。
- **三条判据坑**：
  1. **页面卡加载 → 刷新；导航项找不到 → 重试点击，别刷新**（连续刷新会短暂把左侧导航刷没）。
  2. **别用过高的 `innerText` 阈值判卡死**：图表是 SVG/canvas 不进文本，正常页可能只有 500 字符（阈值 ~260）。
  3. **切标签必须真实点击**：URL 改 `selectedTab=` 对已挂载 SPA 无效。
