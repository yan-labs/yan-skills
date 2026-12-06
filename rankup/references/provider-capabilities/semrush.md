# Semrush 能力明细

> 配套 [`provider-capabilities.md`](../provider-capabilities.md)（主文件含「二、Semrush」计数与通用红线）；改本页同步 [`../../data/provider-capabilities.json`](../../data/provider-capabilities.json)。

## 10 个工具箱速查

| 工具箱 | 页数 | 一句话 | 本项目用途 |
|---|---|---|---|
| **SEO 工具箱** | 22 | 排名、找词、外链、体检、域名概览 | 核心（现有脚本全在这里） |
| **流量与市场（.Trends）** | 28 | 竞品总访客、渠道、人群、AI 流量 | 核心（注意重表格页受 hidden 影响） |
| **AI 可见度** | 10 | 品牌 AI 提及与提示研究 | 读数优先走域名概览；提示研究页本机可直接查 |
| **广告工具箱** | 6 | 竞品投放词、谷歌购物广告、AdClarity | 竞品调研 |
| **内容 / 社交 / 本地 / AI 公关 / 我的报告** | 36 | 发帖、写作、实体店、发稿、导出 PDF | 「做」层或非 Web 场景，不用 |
| **Apps（应用中心）** | 16 | 15 分类共 48 个第三方 App（`enumerated`） | 按节点账号订购不同，见 `$RANKUP_HOME/provider-accounts.md` |

## 实测操作要点与防坑

- **侧栏在 shadow DOM 里**：普通 `querySelectorAll('a')` 扫不到，必须穿透 `snav-sidebar-ribbon-item, snav-sidebar-list-item` 的 `el.shadowRoot.querySelector('a')`。
- **AI 可见度去「域名概览」拿**：`/ai-seo/overview/` 无活动时只显示营销页，启动活动属写操作不执行；`backlink/scripts/semrush-overview.mjs` 已从域名概览整页脚本化读取 `aiVisibility`、`countries`、`aiCitationSources`。例外：AI 可见度下的「提示研究」无付费墙可直接查。
- **读取缓存 / 点击 / 列表副作用**：代理层同请求体约有 1 小时缓存（改后验证须换查询串）；删除确认等按钮 JS `.click()` 无效须用 OpenCLI 真实点击；流量与市场 → AI 流量点「分析」会在共享账号建未命名列表，用完清理。
- **行数上限**：引荐域名与关键词魔法工具约 201 页（~2 万行）封顶，自然排名不封顶。
- **关键词魔法工具的「不可用/请刷新」不是配额锁**：是渐进水合中间态，用 `captureStable()` 等连续两次解析一致即可一次拿齐搜索量/KD/CPC（走 `semrush-report.mjs --report keyword-magic`）。但别把所有空表都当水合——限额页、图表页、营销页各有判据，见 backlink Skill `readiness-must-bind-to-this-query`。
- **空表先换确定有数据的域名复测**：例如谷歌购物广告研究查 `amazon.com` 美国无数据，换 `walmart.com` 立出。
- **代理匿名化陷阱**：gmitm 代理可能把部分第三方域名换成占位假域名（如 `silver-switchboard.net`），遇陌生怪域名先怀疑代理占位。
- **判「功能缺失」前先走三步**：① 中英文名界面搜索；② 试旧路径看 302 跳转（例：PLA Research 已叫谷歌购物广告研究，Content Analyzer 改名内容优化工具，Brand Monitoring 已下架由付费 App 替代）；③ 查官方更新日志。三步走完找不到才记 `knownMissing`。
- **App Center 备注**：不同节点是不同共享账号，App 订阅状态（如 `SERP Gap Analyzer`、`AdClarity` 是否 Active）随节点变化，但「流量与市场」模块实测两节点完全一致；其余 46 个 App 多为独立付费，未试用。
