# seo.box：一张外部工具清单，用来给 rankup 的工具地图做对账

## 目录

- [先说清它是什么，免得按错的期待去用](#先说清它是什么免得按错的期待去用)
- [对账结果：28 条逐条判定](#对账结果28-条逐条判定)
- [会员实测：判定不能靠推断，要用登录态验](#会员实测判定不能靠推断要用登录态验)
- [本轮真正落地的三件事](#本轮真正落地的三件事)
- [seo-audit 判读指引](#seo-audit-判读指引)（全文在 [`seo-audit-reading.md`](seo-audit-reading.md)）
- [什么时候回来读这一篇](#什么时候回来读这一篇)

## 先说清它是什么，免得按错的期待去用

[seo.box](https://seo.box/) 是单页静态导航：28 条外链（工具 16 条含一条重复、浏览器扩展 8 条、博客 4 条），没有 API、子页、sitemap、登录态和自己的计算（实测 2026-08-29）。不要当数据源，也不要写脚本抓它。唯一价值是外部对账：拿别人整理的"做 SEO 该有哪些工具"清单逐条比对我们缺不缺。

遇到同类导航站（工具聚合页、awesome 列表、"100 个 SEO 工具"贴）同样处理：不接入，只对账，结论写成「已覆盖 / 接了 / 不接 + 裁决依据」。

关键词研究的顺序与裁决只见 [entry.md](playbooks/entry.md)；问法链路见 [seo-geo.md](seo-geo.md)，逐问法 Google 读法见 [seo-serp.md](seo-serp.md)，官方工具调用见 [seo-webcafe.md](seo-webcafe.md)。

## 对账结果：28 条逐条判定

口径与 `.rankup/integrations.md` 一致：**✅ 已覆盖**（已有等价或更好的路径）/ **➕ 值得接**（真缺口，已处理）/ **❌ 不接**（附依据，`rankup review` 不要反复催）。

### 工具区（16 条）

| 工具 | 判定 | 依据 |
|---|---|---|
| Google Search | ✅ | [seo-serp.md「逐问法 Google 读法」](seo-serp.md#逐问法-google-读法) |
| Similarweb | ✅ | `backlink/scripts/similarweb-query.mjs` / `similarweb-batch.mjs`，边界见 [`provider-capabilities.md`](provider-capabilities.md) |
| Semrush | ✅ | `backlink/scripts/semrush-*.mjs` |
| Ahrefs（主站） | ✅ 且被低估 | 免费 AWT 档的 Site Audit 是完整的，见「会员实测」；`scripts/ahrefs-site-audit.mjs` 取它 |
| Ahrefs Keyword Difficulty Checker | ❌ | KD 已有 `gefei-keywords` 的 `keyword_difficulty` 与 `semrush-keyword.mjs`（带 `globalVolume`）；Ahrefs 免费版一次一词、要账号、无盘面，是第三个口径，只会造出对不上的数字 |
| Ahrefs Backlink Checker | ❌ | 外链走 `backlink` Skill（Semrush 引荐域 + `ledger.mjs` 证据阶梯）；免费版只给 Top 100 且要注册，不足以支撑判断却足以让人以为查过了 |
| Ahrefs Website "Authority" Checker | ❌ | AS/DR 只作相对参照，`semrush-overview.mjs` 已给 AS；再引一个厂商分数会诱发跨厂商比大小 |
| WooRank SEO Health Checker | ❌ | 全站逐 URL 体检走 `scripts/seo-audit.mjs`，代表页复核走 `gefei-page`；WooRank 免费额度极小，覆盖不了闸门 2「全站每一个 URL」 |
| Google Search Console | ✅ | `scripts/webmaster-sitemap.mjs gsc`、`scripts/gsc-remove-urls.mjs`，见 [`search-platforms.md`](search-platforms.md) |
| Google Analytics（清单重复两次） | ✅ | 接入清单 GA4 一行，`curl` grep `gtag` 验证 |
| Microsoft Clarity | ✅ | `scripts/clarity-setup.mjs`，见 [`analytics-platforms.md`](analytics-platforms.md) 第 1 节 |
| Google Tag Manager | ❌ | 本栈是 TanStack Start SSR，埋点直接进 `<head>`；GTM 会让"curl 线上 HTML grep beacon"的验证失效 |
| PageSpeed Insights | ➕ | `scripts/pagespeed.mjs`，走网页版 pagespeed.web.dev，不走带 key 的 API（2026-08-31 改），见「落地的三件事·一」 |
| GTmetrix | ❌ | API 要登录拿 key，免费账号只有 5 个 trial credit（实测 2026-08-29）；PageSpeed 网页版免 key 且多给 CrUX 现场数据与样本量档位 |
| WhereGoes（重定向追踪） | ➕ | 能力要，网站不用：`curl -sIL` 本地即可，可批量可进 CI，见「二 · 重定向链」 |
| Similarweb（扩展区） | ✅ | `similarweb-query.mjs` / `similarweb-batch.mjs` |

### 浏览器扩展区（8 条）

扩展装在用户已登录的 Chrome 里，与"需要登录态的操作驱动用户本机浏览器"（见 `opencli` Skill）契合。多数扩展不能被脚本调用，判定是"给人用，不进自动化链路"；**唯一例外是 AITDK**：分析面板是跨源 iframe，opencli 能直接读，`scripts/aitdk-opencli.sh` 全自动驱动，既给人用也进自动化链路。

| 扩展 | 判定 | 依据 |
|---|---|---|
| Detailed SEO Extension | ➕ 建议用户装 | 免费；人工复看 SERP 首页（段 1、段 7）时一眼看对方 TDK/H 结构/schema，省人的时间，不进取数链路 |
| Ahrefs SEO Toolbar | ❌ | 要账号，DR/UR 与"不引第三方权重分"冲突 |
| Similarweb Website Traffic Rank | ❌ | 与 `similarweb-query.mjs` 同源 |
| Similarsites Finder | ❌ | 同类站发现走 `similarweb-query.mjs` 的 similar sites 字段 |
| Keywords Everywhere | ❌ | 付费按量；词量口径已是 Semrush + seo.web.cafe 双源，第三个付费口径边际价值为负（其站点有 API 与 MCP 入口，实测 2026-08-29） |
| WooRank Extension | ❌ | 同 WooRank 主站 |
| AITDK Extension | ✅（SEO 标签页）/ ✅（GEO 标签页，可脚本化） | SEO 标签页能力已被 `scripts/seo-audit.mjs` 复刻且能跑全站；GEO 标签页（引用/表格/数字/作者/日期/sameAs/H3）`seo-audit.mjs` 不覆盖，判据在 `checklists.md` 闸门 4b；`aitdk-opencli.sh` 15 个标签页一次跑完（旧结论"报告靠用户贴回"已作废） |
| Wappalyzer | ➕ 能力要 | 技术栈识别服务竞品变现反推（[stage-1-research.md](lifecycle/stage-1-research.md) 1.3）；API 付费 `x-api-key`（实测 2026-08-29），免费替代见「三 · 技术栈指纹」 |

### AITDK 面板全自动取数（`scripts/aitdk-opencli.sh`）

【实测 2026-09-11】一条命令抓 AITDK 面板 15 个标签页，不需人手点或贴回；2026-09-12 复测通过（扩展 1.1.1，两站 16 个 URL 全部 15/15 section）。

```bash
bash <rankup-skill-dir>/scripts/aitdk-opencli.sh <url> [session-name] [output.json] [options]
```

- `session-name` 默认自动生成（URL 哈希 + 时间戳），并发调用不会撞同一标签页；`output.json` 默认 `./aitdk-report-<domain>-<时间戳>.json`。
- `--skip-panel` 只跑 Part A（页面 HTML/robots/sitemap/whois），不碰扩展；没装扩展或只要页面事实时用。
- `--window dedicated`（默认）| `--window foreground`（兜底）；多个 URL 用 `scripts/aitdk-batch.sh`，不手写循环。

**窗口模式**（【实测 2026-09-25】）：旧版硬编码 `--window foreground`，每次抬起并切走用户的 Chrome 标签页，违反 [`discipline.md`](discipline.md)「四条最常被违反的」第 3 条。默认 `--window dedicated` 后 AITDK 工作正常（15/15 section、0 错误、2 分 13 秒，旧版 foreground 基线 2 分 08 秒），全程不抢焦点。单屏机器同时可见的 dedicated 窗口上限是 1：OpenCLI 扩展创建第 2 个专用窗口前做容量检查（`assertDedicatedCapacity`，按显示器面积 ÷ 硬编码 900×620 最小格），**不认 `--window-bounds`**，超限直接报 `dedicated-pool-exhausted`；`opencli browser <s> window status -f json` 的 `pool.capacity` 是权威数字，改不了（要改 OpenCLI 扩展源码）。该检查数的是"窗口存在"不是"窗口忙"，别的 opencli 会话留着空闲专用窗口也会触发同一错误。真并发需要第二块（哪怕虚拟的）显示器（`--window-display` 把 slot 钉到不同显示器）；本机无现成虚拟屏，装 BetterDisplay 是影响整台共享机器桌面的系统级改动，留给用户决定。

**前置条件（少一条就白跑）：**

| 条件 | 说明 |
|---|---|
| Chrome 装了 AITDK 扩展并已登录 | 面板数据要账号，未登录只有空壳 |
| OpenCLI 扩展 ≥ 1.1.1 | 跨源 iframe 支持自 1.1.0；1.1.0 有 OOPIF context 缓存撞号回归（多 section 报 sidebar button not found），改过扩展要去 `chrome://extensions` reload，见 opencli skill 的 `references/our-fork.md` |
| opencli CLI 用仓库构建 | 脚本默认 `OPENCLI_BIN` 指向本机 checkout 的 `dist/src/main.js`（默认值在脚本头部）；npm 全局安装的 1.8.7 tgz 无跨源 iframe 支持会失败，checkout 挪位置就覆盖 `OPENCLI_BIN` |
| `jq` + `python3` | 缺任一则 Part B 自动跳过 |

**抓的 15 个 section**：Overview、Traffic、Backlinks、Adsense、Issues、GEO、SERP、Density、Headings、Images、Links、Social、Hreflangs、Structured、Whois。故意不抓 Settings/Archive（本地 UI）与 Similarweb/Semrush/Ahrefs/PageSpeed/Twitter（会跳外站）。每抓完一个 section 落盘一次，中途被打断也留半份。

### 多个 URL：`scripts/aitdk-batch.sh`（不要手写循环）

```bash
bash <rankup-skill-dir>/scripts/aitdk-batch.sh [--concurrency N] [--out-dir DIR] [--retries N] [--skip-panel] <url...>
```

`--concurrency` 默认 3，按真实 `pool.capacity` 自动下调（单屏机器上是安全串行）；遇 `dedicated-pool-exhausted` 退避 20 秒再重试。每个 URL 独立 JSON + 日志，失败重试一次，产出 `manifest.json`（每 URL 的 `status`/`duration_sec`/`output`/`error`，失败记具体原因，不写成 0 分）。

**输出 JSON 的形状：**

| 字段 | 内容 |
|---|---|
| Part A 字段 | `url` / `title` / `metaDescription` / `canonical` / OGP / Twitter card / `robots` / `hreflang` / `headings` / `links` / `images` / `structuredData` / `robotsTxt` / `sitemapExcerpt` / `whois` |
| `issues` | 页面级问题数组；含 `placeholder-domain-leak`：`og:url`/`canonical`/`og:image`/`twitter:image` 出现 `example.com` 时触发（`SITE_URL` 没在构建期注入的失败模式） |
| `aitdkPanel.sections.<name>` | 每 section 一个对象，含 `raw`（面板全文）与 `fields`（尽力配对的键值） |

### AITDK 研究报告离线分流

用于 [P2 关键词竞争与竞品页面证据](playbooks/research/p2-keyword-root.md#关键词竞争与竞品页面证据p2--p4-共用)与 P4 竞品研究；研究顺序见 [entry.md](playbooks/entry.md)。先用 `aitdk-opencli.sh` 保存完整报告，再离线筛选已有文件，不重新采集有效报告。

```bash
bash "$RANKUP/scripts/aitdk-opencli.sh" '<目标URL>' '<独有会话>' report1.json
# 其他页面同样各存一份完整报告，然后统一离线处理：
node "$RANKUP/scripts/aitdk-triage.mjs" report1.json report2.json --out '<output-prefix>'
```

输出 `<output-prefix>.json`（完整筛选结果）与 `<output-prefix>.md`（给 AI 默认阅读的统计与异常页）。JSON 的 `pages[]` 含 `url/source/status/findings[]`；每条 finding 含 `code/kind/evidence/ref/recheck`。复核时按 `ref` 的 `file#JSON-pointer` 定点读原字段，不展开整份 raw。stdout 只输出统计与产物路径；退出码 `0` 处理完成，`2` 已写报告但有输入/采集缺口，`1` 参数或输出错误，都不代表网站质量评分。`review` 是待判读线索，`reported-defect` 是采集器明确记录的错误，`capture` 是取证缺口。体积统计用 UTF-8 字节与 Unicode 字符数，不声称精确 token 节省。输入文件保持原样，输出不得与输入或另一输出互为同文件/符号链接/硬链接。

- 正常项只统计数量。15 面板仅部分完成、采集错误、必要字段缺失都须显式保留；未知/采集错误不能算通过或竞品缺陷。
- `meta keywords` 缺失、固定字数或关键词密度不作研究筛选的硬失败。AITDK GEO 分是页面结构观察，不是 ChatGPT 自然推荐证据（采样与三清单见 [seo-geo.md](seo-geo.md)）；AITDK 分数不等于 Google 评分或 KD；机械异常只产生复核线索。
- **本脚本只做研究分流，不做上线放行。** 无异常不等于全站合格；段 4 / `rankup review` 仍按闸门检查完整报告。

**解析器短板（消费 JSON 前必须知道）：**

- Overview 的 Title/Description/Keywords 是三行一组（标签、字数计数、值），`fields` 里是计数不是真值，真值在 `unpaired` 或 `raw`。
- Issues、Structured、Headings 是散文式排版，`fields` 基本为空；先读离线异常摘要，确需复核才按指针读 `raw`。
- 重复标签合并成数组（如两个 `Unique`）。
- 【实测 2026-09-13】GEO 总分是切标签页后播动画画出来的，读早了拿到假分数：`raw` 只有五个分类名重复两遍无数字，或顶部总分停在 `0 / 100`，脚本都不报错。`aitdk-opencli.sh` 现对 GEO 做稳定性重试（`geo_score_from_text()`：`GEO Score` 后几行内第一个纯数字行，非空且非 `0` 才收，最多 18 次 × 10 秒）；仍拿不到则 `aitdkPanel.errors` 留 `geo: score unsettled after retries...` 且 `aitdkPanel.ok` 为 `false`，消费前先查，不把 0 分或空分当真实结果。

判读规矩：脚本只采集，判读归你；`fields` 空 ≠ 这项没问题，先看 `raw`。

原理：AITDK 面板是页面里的 `https://extension.aitdk.com/` 跨源 iframe，脚本走 opencli 的 `frames` + `eval --frame` 直接读 DOM，不用剪贴板、坐标或截图；合成键盘事件开面板、不能 reload、点击发完整指针序列等细节见 `opencli` Skill 的 `references/browser-driving.md` 与脚本头部注释。

用于段 3 / 段 4 上线前自检（闸门 4b 的 GEO 那半截）及竞品或自站体检。作为闸门 4c 用时跑全部 15 个标签页，判据见 [`checklists.md`](checklists.md) 闸门 4c。

**【猜测，2026-09-13，未过 `discipline.md` 十五的五层分诊，不得当结论用】GEO 的「缺问句式标题」「缺答案前置结构」两项疑似只认英文句式**：一次非英语站实测里，正文按警告字面要求补了该语言的问句式标题与答案前置结构，线上确认生效后重抓 GEO，分数与警告文案完全没变。只是一次观察（未重跑、未换会话、未人眼对照、未跨页复现），不能当成"AITDK 对非英文页面有缺陷"，也不能据此认为这条 GEO 建议对非英文站可以不管。下次遇到"改了内容、分数纹丝不动"，按 `discipline.md` 十五的五层分诊走；本条另建议同一轮挑 2–3 个语言结构差异明显的页面对照（英文页 vs 目标语言页），确认"分数不变"只出现在非英文页而非全站缓存/延迟，并直接盯着 GEO 报告里这两项的原文措辞。走完五层、确认是平台判据的语言覆盖问题，才写进 [`provider-capabilities.md`](provider-capabilities.md) 或 [`checklists.md`](checklists.md) 闸门 4b，并撤销这条【猜测】。

### 博客区（4 条）

| 来源 | 判定 | 依据 |
|---|---|---|
| Google Search Central Blog | ✅ 一手源 | [`seo-growth.md`](seo-growth.md) 的算法更新时间线与 2026 AI 搜索范式整节由它整合；排障定位先查它，不查二手解读 |
| Google Search Blog（blog.google） | ✅ | 大众产品公告，算法细节仍以 Search Central 为准 |
| Semrush Blog | ❌ | 厂商内容营销，结论缺前提条件；同类判断用 [`experiences/`](experiences)，每条带证据等级 |
| Backlinko Blog | ❌ | 同上 |

## 会员实测：判定不能靠推断，要用登录态验

工具选用表初稿按各站公开页面推断，2026-08-29 用已登录浏览器逐个验证，推翻一条、坐实几条。"值不值得接"取决于所在档位，档位只有登录后才看得见（与"配额前置检查"同一规则）。

| 站 | 实测登录态 | 对判定的影响 |
|---|---|---|
| Ahrefs | 已登录，套餐「网站管理员工具（免费）」(AWT) | 推翻"Ahrefs 只是 ahrefs-setup 那点用途"：免费档看不了别人的站，但自己已验证站点的 Site Audit 完整（定期抓取、健康评分、20 个分类报告，不耗按次配额） |
| GTmetrix | 未登录 | ❌ 成立 |
| WooRank | 未登录 | ❌ 成立 |
| Wappalyzer | 未登录 | ❌ 成立，技术栈走 curl 指纹 |
| Keywords Everywhere | 未登录（只有 Get API Key） | ❌ 成立 |

### Ahrefs AWT 免费档：边界在哪、能拿什么

**能**：自己已验证站点的完整 Site Audit（内链失效、重定向链、HTML 标签、可索引性、hreflang、图片、性能、抓取日志、历史健康分）。**不能**：查别人的站、Keywords Explorer 词量与 KD、Content Explorer（点进去是升级页）。

所以 Ahrefs 在 rankup 里是自有站点的第二台爬虫，不是关键词或外链工具（分别归 `gefei-keywords`/Semrush 与 `backlink`）：

| 替谁干活 | 现状 | 拿 Ahrefs 之后 |
|---|---|---|
| 闸门 1「内链零 404」 | 自己抓全站内链逐条请求 | Site Audit 的 `links` 报告按周自动做并保留历史 |
| 闸门 2「TDK 全站逐 URL」 | `seo-audit.mjs --sitemap` | `html-tags` 报告作第二双眼睛，两边都说没问题才算数 |
| 段 5 / 段 7 的 301 检查 | `curl -sIL` 逐条 | `redirects` 报告给全站重定向链 |

**两边不一致以自己的脚本为准**：Ahrefs 抓的是上次抓取时的站（可能几天前），`seo-audit.mjs` 打的是此刻线上；日期对不上就不是矛盾，`projects` 输出里的"最后一次抓取"必须记进 `audit.md`。

**MCP / API v3 在免费档拿不到 Site Audit**：`site-audit-projects`、`site-audit-issues` 即使 MCP 已连通也一律回 `Insufficient plan`；读自己站审计的唯一通路是 `ahrefs-site-audit.mjs` 驱动浏览器。

**逐 URL 清单藏在 `issues --json` 的链接里**：`report <id> issues --json` 每条问题带 `links`，形如 `data-explorer?columns=...&filterId=...&issueId=...` 的相对路径，原样当报告名传给 `report <id> <这段路径>` 即得逐 URL 表。`filterId` 动态生成，不进 `routes` 清单，每次从当次 `issues --json` 现取。已在「仅一条 dofollow 内链」「重定向链」「元描述过短」「缺失 alt」四类上跑通。

**免费档特有的判读噪音，别当真报警：**

- 「缺失替代文本」把 `alt=""` 也算缺失；遇到直接补文案（对读屏器零负面影响），不与判定标准较真。
- 「变更的页面未提交至 IndexNow」是 Ahrefs 自家集成没配 key，与站点有没有推送 IndexNow 无关；免费档界面没有可填 key 的入口，消不掉，判"不追"。
- 「标题/描述/字数已更改」是变更通知不是缺陷；重定向链报告里 `http://` 与 `www.` 入口各自一跳收敛到规范域的 301 是正常路径。

**判读顺序「先复算、后动手、再核销」**：Ahrefs 报的每条先用 `seo-audit.mjs --sitemap`（或对应本地脚本）独立复算，逐 URL 对上再改；改完手动点一次「新的抓取」核销（免费档有几千次抓取额度）。

### 关于走 API（用户问过，结论）

账号里有 API 密钥（范围 `MCP`、无限制、消耗 0），脚本没走它：①密钥在页面上打码，取出要抠 network 或读剪贴板，为省一次浏览器调用搬运凭据不划算；②`api.ahrefs.com/v3/*` 不带鉴权一律 403，猜不出免费档放行哪些端点（`/v3/public/keyword-difficulty` 等猜测路径全 404；匿名可用的只有 `/v3/public/crawler-ip-ranges` 与 `/v3/public/crawler-ips`，对配 robots/防火墙白名单有用）；③浏览器路径此刻通且不碰凭据。要走 MCP 是用户自己配的事，脚本不去搬密钥。

## 本轮真正落地的三件事

对账的产出是下面三个能挂进环节的东西，其余 25 条已覆盖或已判死。

**一 · PageSpeed 网页版（补上闸门 6 缺的那一半）与 LHR 直抠**：全文移到 [`seo-audit-reading.md`](seo-audit-reading.md)。

### 二 · 重定向链：用 curl 检查跳转路径

```bash
curl -sIL -A 'Mozilla/5.0' https://example.com/old-page | grep -iE '^(HTTP/|location:)'
```

[`experiences/webcafe-topics.md`](experiences/webcafe-topics.md) 第五节已有硬结论"302/307 不传权重"，但此前没有地方写怎么查一条 URL 走的是 301 还是 302，判据有了量具没有。该在三处查：段 5 域名接入后（裸域 → www、http → https 几跳、是否 301）；段 7 改过 URL 之后（旧页跳转是否 301）；段 6 验收外链时（对方链接若经跳转中转，跳的是什么码，见 backlink 证据阶梯）。

**Cloudflare「从 WWW 重定向到根」模板会在 `http://www` 入口多跳一次**：模板匹配条件写死 `https://www.*`，`http://www` 先被「Always Use HTTPS」升级成 `https://www.*` 再撞重定向规则，形成两跳（实测）。不是"关掉 Always Use HTTPS"（Single Redirects 本就先于它执行，关了也不解决）。正确做法：匹配条件按主机名判断、不含协议 `(http.host eq "www.<域>")`，目标写 `concat("https://<域>", http.request.uri.path)` 并保留 query string，状态码 301，任何协议进来的 `www` 入口一跳到位。

### 三 · 技术栈指纹：竞品变现分析的输入

Wappalyzer API 收费，但识别信号大多在响应头和 HTML 里；[`stage-1-research.md`](lifecycle/stage-1-research.md) 1.3 要的"他赚谁的钱、怎么收"往往一次 `curl` 就能定：

```bash
curl -sSL -A 'Mozilla/5.0' https://competitor.example -D - -o body.html | head -40
grep -oiE '(gtag|googletagmanager|clarity\.ms|cloudflareinsights|plausible|umami|posthog|stripe|paddle|lemonsqueezy|creem|adsbygoogle|carbonads|ezoic|mediavine)' body.html | sort -u
```

命中 `stripe`/`paddle`/`lemonsqueezy`/`creem` → 订阅或买断；命中 `adsbygoogle`/`ezoic`/`mediavine` → 靠广告，商业模型是流量规模，定位对标时不能照抄它的功能取舍（见 [`stage-1-research.md`](lifecycle/stage-1-research.md) 段 1 必做动作第 8 条（1.3 节）：照抄变现方式不同、不可比的竞品是明确的失败模式）。同源站群用 `scripts/demand/site-network.mjs`（按 GA/GTM/AdSense ID 反查），技术栈指纹是它的单站版本。

## seo-audit 判读指引

`seo-audit.mjs` 只出观察记录，error / warning 分级与判读全文在 [`seo-audit-reading.md`](seo-audit-reading.md)。

## 什么时候回来读这一篇

| 环节 | 用它的哪一条 |
|---|---|
| 段 1 · 竞品拆解与变现反推 | 第三节「技术栈指纹」；Detailed SEO Extension 用于人工复看首页 |
| 段 5 · 域名与 DNS 接入完成后 | 第二节「重定向链」 |
| 段 4 · 闸门 6 性能 | 第一节 PageSpeed 网页版，实验室与现场都要有 |
| 段 7 · 改过 URL 之后 | 第二节「重定向链」 |
| 段 7 · 排障定位算法更新 | 博客区：只信 Google Search Central Blog |
| 段 6 · 外链验收 | 第二节「重定向链」 |
| 有人推荐"一个很全的 SEO 工具站" | 开头那条规则：不接入，只对账，三态判定写清裁决依据 |
