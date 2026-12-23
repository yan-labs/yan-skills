# 面板能力 × 现有脚本：覆盖、缺口与写脚本硬约束

> 配套 [`provider-capabilities.md`](provider-capabilities.md)（平台有什么）与 [`capability-map.md`](capability-map.md)（最新全量能力底账）。排优先级看工作流频次，不看页面数；Semrush Local/Social/AI PR/My Reports/Content 及 Similarweb 广告/排名跟踪/5 个独立产品（约 60 页）不进需求也不算覆盖率分母。

## 一、已覆盖脚本与必知限制（别重造）

| 脚本 | 覆盖报表 | 必知限制 |
|---|---|---|
| `semrush-overview.mjs` | 域名概览整页 23 区块（含 AI 可见度、国家分布、外链） | 不传 `--db` 默认全球，但自然搜索/广告区块跟账号国家走，全球请求须配 `--organic-db` 钉住 |
| `semrush-batch.mjs` | 域名概览批量流量卡片 | 无全球选项，`organicTraffic` 恒为单国库 |
| `semrush-report.mjs` | organic-overview / positions / pages / competitors / backlinks-list / backlinks-overview / keyword-overview / keyword-magic / referring-domains | `keyword-magic` 按 DOM 列名取值并靠 `captureStable()` 过渐进水合（约 201 页上限） |
| `semrush-keyword.mjs` | 关键词概览 | 唯一给 `globalVolume`；bulk 模式丢 `globalVolume`/`byCountry`；`byCountry` 仅 Top-N 不可求和 |
| `semrush-traffic.mjs` / `semrush-trends.mjs` | .Trends 总览；后者加来源与目标、国家、主要页面、自然词、付费词等子报表，批量可续跑 | 给总访问量（可与 Similarweb 互校）；图表型路由没有数据表，数字在 `text` |
| `similarweb-suite.mjs` | 每站 9 份：总览、渠道、国家、落地页×3、关键词×3 全分页 | 总览访问量与渠道合计是两个分母；国家分布可能是 6 个月窗口 |
| `similarweb-query.mjs` / `similarweb-batch.mjs` | performance / channels / similar-sites / audience-geo / site-keywords | `audience-geo` 仅抓地理标签；`noDataTextObserved` 是页面原文事实，非判决 |
| `similarweb-keywords.mjs` | Keyword Generator（phraseMatch / relatedKeywords / trending / questions） | 按 `.swReactTable-column` DOM 列读防空值错位，按列名映射，当前仅读首页 100 行并标 `[partial]` |
| `payment-referrers.mjs similarweb` | 支付网关引荐域名 | 绑定支付场景，份额未配对时如实留空 |

## 二、仍待补的缺口（按工作流频次）

1. **Similarweb Search Competitors**：按词看各站随时间的市场占比变化。
2. **通用化 Similarweb Referrals**：从 `payment-referrers.mjs` 抽离通用引荐域脚本（保留未配对不硬凑逻辑）。
3. **Semrush Keyword Gap / Backlink Gap**：一次拿差集，省去逐站拉表再做集合运算。
4. **Semrush 多国家库求和封装**：`--db` 强制必填，多国求和显式输出逐国并列 + `sumOfListedCountries`（绝不伪装成 `globalVolume`）。

## 三、写新脚本与修短板的硬约束

- 复用基础设施：零外部依赖，CLI 参数与输出全用 `opencli-core.mjs`；打开面板一律 `launchTool()` + `gotoInTool()`，绝不手拼深链 URL；Similarweb 解析逻辑统一进 `lib-similarweb.mjs`。
- 防静默错数：数值必须过 `captureStable()`；错误日志过 `redactSecrets()`；双出口（`--out` + `--json`）；批量脚本同步前台 + 逐行 JSONL + 可续跑；长表滚动必须设 `--limit` 硬上限；新增报表同步登记进 `tools-share-evidence.mjs` 的 `REPORTS`。
- 反面写法：别照抄 `websiteanalysis` 的 `*` 路由去开 Keyword Research（会变空白页）；就绪判据只认表体数据行，不认筛选 chip；新脚本强制必填 `--db`（不沿用默认 `jp`）；绝不点「导出」按钮。
- 修现有短板只看一条线（会不会造成静默错数）：Similarweb 内部两张表差 6%–35% 只报 `crossReport` 冲突绝不取平均；bulk 缺字段显式输出 `fieldsUnavailableInThisMode`；`below-floor` 支持 `--recheck-below-floor` 重核；中文面板标签全 null 且正文非空时返回 `{__parseFailed: true}` 报错而非落空行。
