# Semrush / Similarweb 平台能力测绘

AI 生成供应商 Kie 的可选接入、能力与脚本统一见 [Kie 分支](integrations/kie.md)；本页不重复其模型与操作。

**这份文件回答：两个付费面板能拿什么、拿不到什么、读数怎么防坑。** 机读版本在 [`../data/provider-capabilities.json`](../data/provider-capabilities.json)（`node scripts/rankup-cli.mjs catalog <provider>`）；改了本页计数必须同步 JSON 并跑 `provider-doc-sync.test.mjs`。

发现面板与记录不符，先按 [`discipline.md`](discipline.md) 十五做五层分诊（重跑、会话、配额、截图、跨时段复现），确认真漂移才改本页。

## 先说验证强度：枚举数 ≠ 验证数

| 平台 | 枚举页面 | 真正取过数据 | 说明 |
|---|---|---|---|
| Semrush 工具箱 | 102 | **16** | 另 49 页属「做」层按红线不执行 |
| Semrush 应用中心 | 16 | — | 仅分类列表页，不并入分母 |
| Similarweb | 73 条路由 | **30** | 未知路由会静默重定向，见 [`similarweb.md`](provider-capabilities/similarweb.md) |

引用任何能力前先查 JSON 里是否带 `observed`，没有的就是仅枚举到名字。

## 零、先记住这一句

| 平台 | 定位 | 什么时候用 |
|---|---|---|
| **Semrush** | 工具箱 + 施工队 | 查分国家精确关键词量、谷歌排名、外链、竞品广告 |
| **Similarweb** | 望远镜 + 卫星图 | 看全站流量大盘、行业格局、渠道构成（不要拿它查单词量） |

不要拿 Semrush 的自然搜索模型外推当全站总访问量（小站会严重低估）；口径差异见 [`experiences/webcafe-experiences.md`](experiences/webcafe-experiences.md)。

## 〇·五、跨平台哪些数能并列，哪些不能

- **总访问量与桌面/移动占比可互相校验**：Semrush 的 Traffic & Market（.Trends）给的是总访问量，实测与 Similarweb 偏差在 2.4% 以内（差到数量级说明有一边错了）。
- **跳出率、页数/访问仅作大致参考**；**平均访问时长不能并列**（实测差近一倍，定义与会话超时口径不同）。
- 报告中转述时注明两家的时间窗口差异（整月 vs 最近 28 天）。

### 空表不等于没数据

- 读到 0 行先分清：每日报告限额、页面 `visibilityState === 'hidden'` 未水合、或本来就没表格（仅图表 / 列表文本）。
- 写脚本必须先读 backlink Skill 的 `readiness-must-bind-to-this-query` 和 `hidden-tabs-do-not-hydrate`：只采信 `visibilityState === 'visible'` 且通过 URL/域名绑定核验的读数；判空必须有页面渲染完成的正向信号，拿不到就记 `inconclusive`，绝不记「无数据」。
- 2026-08-29 DOM 探针作废结论（shadow DOM 穿透与三条硬闸门）见 [`dom-probe-audit-2026-08-29.md`](provider-capabilities/dom-probe-audit-2026-08-29.md)。

## 一、把功能分成三层：看 / 追 / 做

| 层 | 含义 | Semrush | Similarweb | 本项目用法 |
|---|---|---|---|---|
| **看** | 输域名/词出一次性报告 | 强 | 最强 | 现有脚本全在这一层 |
| **追** | 定时监控与告警 | 很强 | 弱 | 目前无脚本覆盖 |
| **做** | 改配置、建项目、发内容 | 很强（49 页） | 几乎无 | 红线禁止执行 |

### 面板操作红线与避坑

- **禁止点击写操作或付费入口**：创建项目 / 提交 / Export / 导出 / 下载 / 升级 / 购买 / 试用一律不点（共享账号会扣配额或改状态）。
- **凭据不落盘**：Cookie、Authorization、token、JWT 绝不进证据、日志、回复。
- **不串会话**：不复用、等待或关闭别人的 OpenCLI 会话；档位与配额只在启动时读一次，不反复重开会话。
- **卡加载先刷新**：正文空白或 spinner 不停时刷新 2–3 次再判 `unavailable`，绝不写成「功能不存在」或「零流量」。不要用 `opencli wait time N`（实测不到 1 秒返回），改用 `wait selector`/`wait text` 或页内 `setTimeout`。
- **空表先查限额**：Tools Share 每个节点是独立共享账号；表头正常但表体出现「已达到每日报告限额」时直接换节点重跑，别误判域名没数据：
  ```bash
  node backlink/scripts/tools-share-node.mjs list --tool semrush
  node backlink/scripts/tools-share-node.mjs probe --tool semrush --nodes 1,2,3
  ```

## 二、Semrush：10 个工具箱、118 个页面

账号档位 **GURU**（当前状态看本机 `$RANKUP_HOME/provider-accounts.md`）。侧栏 shadow DOM 读法、10 个工具箱明细、判缺失三步与限额规则见 [`provider-capabilities/semrush.md`](provider-capabilities/semrush.md)。

## 三、Similarweb：23 个能用的模块 + 5 个买不起的

Similarweb 按产品线分卖；模块明细、5 个独立付费产品与静默重定向坑见 [`provider-capabilities/similarweb.md`](provider-capabilities/similarweb.md)。当前档位以本机 `$RANKUP_HOME/provider-accounts.md` 为准。

### 哥飞开放 API：趋势与意图补充

独立于共享面板，通过官方 `gefei` / `gefei-keywords` Skill 调用（以实时 `tools` 目录价格为准，保存原始结果与 `credits.charged`）：

| 接口 | 用途 | 关键参数 |
|---|---|---|
| `google_trends` | 候选曲线与新词交叉核验（`gt.py` 付费备选，不含地区/热搜/短窗） | `--keyword` + `--compare` ≤5 词，`--range 7d/30d/90d/12m/5y`，`--geo` |
| `trends_rising` | W3 批量挖上升词 | `--roots` ≤20 或 `--preset`，`--range 7d/30d/90d`，`--max_fetch` ≤8 |
| `search_intent` | 批量意图分类（阶段 6 仍看真实 SERP） | `--keywords` 每批 ≤200，`--hl` 对齐语种 |

## 三·五、AI 侧数据（AI 引荐 / AI 可见度）能力表

**核心前提**：现有面板都给不出词级「每月在 ChatGPT 被问多少次」的实测绝对量；只有主题建模量、竞品 AI 引荐访问量、自有站统计三类互相不可换算的数据（用途见 [seo-geo.md](seo-geo.md) 步骤 1）。

| 数据源 | 给什么 | 适用 | 现状与注意 |
|---|---|---|---|
| Semrush 域名概览 · AI 可见度 | 提及数、被引页、分平台可见度与来源域 | 竞/自 | `semrush-overview.mjs` 已脚本化（提示库抽样，非流量） |
| Semrush AI 可见度 · 提示研究 | 主题 AI 搜索量、提示数、品牌、来源域 | 竞 | 本机可用，无脚本；簇级建模，仅同工具内比相对大小 |
| Semrush 流量与市场 · AI 流量 | 域名/URL 级 AI 平台月访问量 | 竞 | 本机可用，无脚本；提交域名会建列表（写副作用），小站常无数据 |
| Similarweb AI 流量 | 总 AI 引荐、平台占比、热门落地页 | 竞 | `ground-truth.mjs` 读 `ai-traffic`；`similarweb-query.mjs` 未覆盖 |
| Similarweb AI 品牌可见性 / 研究 | 品牌可见度、提示追踪 | 竞/自 | 独立付费产品或名额满，本机拿不到 prompt 级读数 |
| GA4 / Ahrefs WA / CF AI Crawl | 自有站 AI Assistant 流量与 AI 爬虫日志 | 自 | 免费自有实测；无 referrer 的 AI 流量会落进 Direct（约 20%–40%） |
| Bing AI Performance / GSC GenAI | Copilot/Bing 引用与 Google AI 概览/AI 模式点击与曝光 | 自 | 免费实测；不含 ChatGPT。GSC 自 2026-12-09 起 API `scope=generativeAi` 返回点击、展示与 CTR（数据自 2026-05-18 起，无查询词与排名拆分），优先 `scripts/gsc-api.mjs ai`，无凭据时再走浏览器兜底 |
| Ahrefs Brand Radar | 跨平台提及、Impressions（Google 量加权） | 竞/自 | **现阶段不接**（缺独立提问量，等于套一层 Google 量）；仅用免费 WA |

**读数铁律**：
- Semrush 与 Similarweb 的 AI 引荐相差可达 1.5–5.7 倍，不可相加或混用口径。
- 提示研究的主题量不能拿去和精确词 Google 月量相除。
- 小站面板查不到写「未知」，不写 0；AI 需求只作二次加权。

## 四、已知边界（没摸到的地方）

- **跨产品线清单别混算缺口**：Similarweb 官网列出的很多功能属于另外 4 个独立付费产品（应用/销售/零售/库存情报）或营销站导航（如 AI Agents），不是 Web Intelligence 面板缺失；⌘K 只搜域名和报表，不搜功能名。
- **未覆盖 / 受限项**：Semrush 49 个写操作页与 AI 工具箱活动页按红线不执行（AI 读数去域名概览拿）；Similarweb 5 个独立产品买不起，高级版功能页路由存在但内容区恒空（`route-exists-content-empty`）；`similarweb-query.mjs` 的 `audience-geo` 只抓 geography 标签，未覆盖 demographics/interests/overlap（不要把账号有能力当脚本能抓）。

## 四·五、API / MCP：整条线判死，别再试

**通用判据：共享账号代理只出借浏览器会话，不出借账号；任何需要账号级 API key 或 OAuth 授权的接口一律不可用。** 绕过面板取 key 或走 OAuth 授权撞红线。浏览器抓取是这个账号形态下唯一正确路径。

- **全部不可用**：Semrush Analytics/Projects/Trends API 与 MCP（`units=0`）、Similarweb REST/Batch API 与 MCP（需 Business/Enterprise）、Ahrefs MCP（`Insufficient plan`）。
- **若日后自购订阅**：Semrush 优先用 `phrase_these` / `phrase_all`；Similarweb 先调免费 discovery 端点（`/v3/batch/tables/describe` 等）。注意 AI 板块、关键词魔法聚簇和写操作 API 同样拿不到，且 API 不会消除两家口径差异。

## 五、改这份文件的规矩

1. 只写实测；摘自官方文档必须标 `[官方文档,未实测]`。
2. 判「缺失」前先走 [`semrush.md`](provider-capabilities/semrush.md) 的三步核对；不确定一律写 `bounded` / `unknown`，不写 0 或「不支持」。
3. 改计数或路由后同步 [`../data/provider-capabilities.json`](../data/provider-capabilities.json)，跑 `node --test rankup/tests/provider-cli.test.mjs rankup/tests/provider-doc-sync.test.mjs`。
