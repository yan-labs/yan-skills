# 兄弟 Skill 编排表：什么时候不该自己动手

同一台机器上还装着一批和网站增长相关的 Skill，其中几个能干 rankup 干不了或干得差的事。本表说明哪几个值得加载、解决什么、和 rankup 自己的脚本怎么分工。

- 加载有成本（每个 `/skill-name` 把它的 SKILL.md 灌进上下文，大的上千行），默认答案是不加载；只有下面明确写了「接」的、且满足触发条件的才加载。
- 接入的唯一理由是「rankup 现在做不到或做得差」；每条都写了取舍理由，不同意就别接。
- 每条都是读过对方 SKILL.md 后写的。已安装情况用 `ls ~/.agents/skills` 核对；`anysearch`、`gefei-competitor`、`gefei-domain`、`gefei-page` 在 Mac Mini 上有、MacBook 上没有，换机器先确认。

## 目录

- 一、一句话 → 该不该叫兄弟 Skill
- 二、判定「接」的：分工与加载条件
- 三、判定「不接」的：以及为什么
- 四、取舍原则（下次有新 Skill 装进来时按这个判）

## 一、一句话 → 该不该叫兄弟 Skill

| 用户大概会这么说 | 谁来干 |
|---|---|
| 「这个词能不能做」「这词多少量」「难不难」 | **rankup 自己**（官方 `gefei-keywords` Skill + `backlink/scripts/semrush-keyword.mjs`） |
| 「帮我挖一批长尾词」→ 已经有几十上百个词，要分组排序 | **rankup 自己**：按意图（informational / commercial / transactional）分层、聚成内容簇再排先后，见「词表分层与聚类」 |
| 「帮我挖一批长尾词」→ 手上只有一个词根 | **rankup 自己**（`demand/word-roots.mjs` 扩形态 → 按 [SERP 取数路线](seo-serp.md#serp-取数路线)拿相关搜索 / PAA → 再分层聚簇） |
| 「怎么被 AI 引用」「AEO/GEO 怎么做」→ 问为什么、值不值 | **rankup 自己**（[`seo-ai-search.md`](seo-ai-search.md)：Google 官方指南、Information Gain、Preferred Sources；ChatGPT 侧需求验证与推荐位见 [`seo-geo.md`](seo-geo.md)） |
| 「怎么被 AI 引用」→ 问这篇文章要写成什么形状 | **`/write`** 写稿改稿，结构判据按 [`seo-ai-search.md`](seo-ai-search.md)「2026 AI 搜索范式」 |
| 「加个结构化数据」「JSON-LD 怎么写」 | **rankup 自己**：按页面类型直接写 schema.org JSON-LD，上线后用 `seo-audit.mjs` 和 Rich Results Test 回读；不另找模板库 Skill |
| 「帮我看看这站有什么 SEO 问题」 | **rankup 自己**（`seo-audit.mjs --sitemap` + `pagespeed.mjs collect`（`plan` 只出链接不采数，仅兜底）+ `ahrefs-site-audit.mjs`） |
| 「查一下 X 是怎么回事」「这个 Google 更新到底改了什么」 | **`/anysearch`**。rankup 的 demand/ 只吃结构化源 |
| 「大家怎么评价 X」「小红书/推特/B站上怎么说」 | **`/agent-reach`**，补 [`capability-map.md`](capability-map.md) §二「用户的原话」缺的取数通路 |
| 「这个领域现在有哪些 skill」「别人写过没」 | **`find-skills`**；要「最近 7 天新冒出来的」才用 `demand/github-skill-search.mjs --mode recent` |
| 「写篇长文」「这稿子 AI 味太重」「写一下这页的文案」「英文写得地不地道」 | **`/write`**：所有语言的写作入口，起稿、改稿并过内置稿件体检；工具首页、长尾内页、FAQ、title、description 走它的站内页面卡 `write/references/cards/site-page.md`；文章类页面的资料采集与上线走 `/blog`，正文仍由 `/write` 写 |
| 「扩词想不出角度了」 | **rankup 自己**：按痛点 / 对比 / 场景 / 问句四个方向扩，见 [`trends.md`](trends.md) W2 第一步 |
| 「用 cf CLI」「管理 Cloudflare zone / DNS / 域名」 | **`/cf-cli`**；项目已有的构建与部署工作流见 [`cloudflare-stack.md`](cloudflare-stack.md) |
| 「部署 Worker」「wrangler 报错」 | 现有项目照常用 `wrangler`，流程见 [`cloudflare-stack.md`](cloudflare-stack.md)；账号级资源发现用 **`/cf-cli`** |
| 其他任务 | **rankup 自己**。先查 [`capability-map.md`](capability-map.md) |

## 二、判定「接」的：分工与加载条件

### 词表分层与聚类 —— rankup 自己做，不另找 Skill

数已经由 rankup 拿到：官方 `gefei-keywords` Skill（KD + top9 盘面 + linkBudget）、`backlink/scripts/semrush-keyword.mjs`（分国家量/KD/CPC + globalVolume，`--bulk` 一次 100 词）、[SERP 取数路线](seo-serp.md#serp-取数路线)（自然结果 + 相关搜索 + PAA）、`demand/word-roots.mjs`（词根扩形态）、`demand/keyword-value.mjs`（CPC 折算）。词表超过二三十条时，直接在这份数据上按意图分 informational / commercial / transactional，把 SERP 结果高度重合的词聚成一簇（一簇对应一页），再按量、KD 与变现价值排先写哪几页、怎么组内链。[`trends.md`](trends.md) W2 第四步的决策表管单词维度，簇维度按这里补齐。

### `/anysearch` —— 非结构化调研通路

| | |
|---|---|
| 能干什么 | 带 CLI 的实时检索：`search`、`batch_search`（并行多查询）、`extract`（URL 全文抽取）、`get_sub_domains`（垂直领域检索，finance/academic/security/gaming 等）。匿名可用，有 key 则限流更松 |
| 与 rankup 的分工 | **补充。** rankup 的 `demand/` 全是结构化源（榜单接口、商店 API、sitemap、SERP JSON）；问题变成「这个赛道 2026 年发生了什么」「这次核心更新改了什么」「这个平台的政策变了没」时，rankup 只剩裸 WebSearch，anysearch 补这条通路 |
| 和 `demand/serp-query.mjs` 的区别 | `serp-query.mjs` 要「谁排在前面」（organic 名次、首页/内页构成、域名命中计数，判竞争度），仅为 serper.dev 的可选兜底，默认采集见 [SERP 取数路线](seo-serp.md#serp-取数路线)；anysearch 要「这件事的事实是什么」（正文内容）。**判竞争度不用 anysearch，查事实不用 serp-query** |
| 什么时候加载 | 对账与段 1 的赛道与市场调研；排障时搞清某次算法更新的事实；写内容前的素材收集 |
| 什么时候不加载 | 已知要查的是榜单/商店/sitemap/SERP（rankup 有专用脚本，更准更快） |

### `/agent-reach` —— 「用户的原话」缺的取数通路

| | |
|---|---|
| 能干什么 | 15 个平台的多后端取数：小红书、推特/X、B 站、Reddit、Facebook、Instagram、V2EX、LinkedIn、YouTube、GitHub 代码检索、播客、RSS、任意网页。6 个通道零配置，`agent-reach doctor --json` 看每个平台走哪条后端 |
| 与 rankup 的分工 | **补一个已知的空位。** [`capability-map.md`](capability-map.md) §二「手工源」里「用户没被满足时的原话」一行配方在 [`demand-sources.md`](demand-sources.md) §八，但取数方式只写「浏览器或搜索」，没有工具；agent-reach 覆盖其中 V2EX / X / YouTube / Reddit。rankup 自己只有 `demand/reddit-wishes.mjs`（Reddit 许愿句式）和 `demand/hn-signals.mjs`（HN），中文社媒一个都没有 |
| 什么时候加载 | 要中文社媒（小红书 / B 站 / V2EX）或推特上的用户原话；做中文市场的需求挖掘 |
| 什么时候不加载 | 只要 Reddit 许愿句式（`reddit-wishes.mjs` 更专、直接出 template 字段）；只要 HN（`hn-signals.mjs`）；要发帖/评论（agent-reach 只读不写，rankup 也不做写操作） |

### `/write` —— 多语言写作与去 AI 味

| | |
|---|---|
| 能干什么 | 挖素材、定结构、按拍推进、诊断初稿与改稿；文案、标题与传播钩子、翻译与摘要、公众号排版。自带起稿、改稿与去 AI 味体检，不依赖别的 Skill |
| 稿件体检 | 内置 `scripts/check.py`（中英文都查），判据在 `write/references/check.md` |
| 与 rankup 的分工 | rankup 判断持续产内容的时机与 Information Gain 要求（见 [`seo-growth.md`](seo-growth.md)）；`/write` 把素材写成稿件。缺素材先收集，不编造事实、数据与来源 |
| 顺序 | `/write` 起稿、改稿并过体检（站内页面按站内页面卡）→ 结构按 [`seo-ai-search.md`](seo-ai-search.md) 核对能否被 AI 引用 → 上线后 `seo-audit.mjs` 查 TDK 与密度 |
| 硬边界 | 所有语言的写作与体检按 `/write`；文章类页面（blog、模型页、对比文）的资料采集与上线走 `/blog` |
| 什么时候加载 | 实际要写稿、改稿、写文案、翻译、摘要或排版时 |

### `/blog` —— 自有的站内文章与模型页流程

| | |
|---|---|
| 能干什么 | 为 AI 视频站制作模型页、文章和对比页：先存一手来源，再写正文、做封面并评判页面 |
| 与 rankup 的分工 | rankup 判断做哪一页、段 4 体检与上线；要写文章类页面（blog、模型页、对比文）先读 [`blog/SKILL.md`](../../blog/SKILL.md)；工具首页、长尾内页、FAQ、title、description 走 `/write` 的站内页面卡 |
| 联动 | 与 write / gefei / opencli 并列：评判阶段调用官方 `gefei-page`，浏览器取数落在 `opencli` |
| 什么时候加载 | 写页面内容、写文章、model 页、模型对比、产品对比、补参考视频、封面图 |

### `/cf-cli` —— 已接入，本条只做登记

新版 Cloudflare CLI 使用规范：先 `cf cli search` 再读命令帮助与 API schema；账号级资源、zone、DNS 和域名操作用它发现当前能力。现有项目的 `wrangler deploy` / `wrangler types` / D1 迁移照常用 `wrangler`（流程见 [`cloudflare-stack.md`](cloudflare-stack.md)，不另装 Skill）；Workers AI、Vectorize、Agents SDK、WAF、Tunnel 这类平台深度用法按 `cf cli search` 和 Cloudflare 官方文档查。
rankup 自己只保留 `cf-zone-setup.mjs`（zone onboarding，Wrangler 没有 zone 命令）、`cf-analytics-setup.mjs`、`cf-agent-baseline.mjs` 三个补缺口的脚本。

## 三、判定「不接」的：以及为什么

### 站点 SEO 体检 —— 只走 rankup 自己的脚本链路

「帮我看看这站有什么 SEO 问题」的链路：`seo-audit.mjs --sitemap` → `pagespeed.mjs collect`（默认路径，直接落 LHR JSON；`plan` 只出链接、不采数，仅兜底）读实验室+现场两套 → `ahrefs-site-audit.mjs report`（第二双眼睛）→ 判读对 [`seo-box.md`](seo-box.md) + [`checklists.md`](checklists.md) 段 4。`seo-audit.mjs` 只出观察记录 `{code, observed}`，分级在 [`seo-audit-reading.md`](seo-audit-reading.md)「seo-audit 判读指引」。不加载任何以「先问用户几个问题」开场的审计类 Skill，它和 [`discipline.md` 一](discipline.md#一执行纪律全权委托)的全权委托冲突。

### 缺 Skill 的处置：一律 find-skills 安装，不跳过、不现写替代

本 Skill 点名的任何兄弟 Skill（`write`、`blog`、`imagegen`、`backlink`、`opencli`、`agent-reach`、`anysearch`、`gefei` 系列、`cf-cli`、`tuner`……）在当前机器上不存在时，处置只有一种：加载 `find-skills`，按名字搜索并安装（给出 `npx skills add <owner/repo> --skill <name> -g -y` 这类命令），装完再继续。
理由：每台机器装的 Skill 集合不同，本文件只保证「该用什么」，不保证「已经装了」；遇缺就跳过会让流水线静默少一条腿（社区验证没跑、文案没去 AI 味），现写替代又回到重造轮子。装完的 Skill 若是 example-owner 自家的，`node scripts/link-skills.mjs`（仓库根脚本）会把它链回仓库真源。

### 其余：明确不接的清单

| Skill | 判定 | 理由 |
|---|---|---|
| `find-skills` | **已接入，找 Skill 的默认入口** | 写在 [`integrations.md`](integrations.md)（安装命令被 `validate-rankup.mjs` 断言锁住，不要删），是「能力缺口 → 搜 Skill → 记进 `decisions.md`」流程的一环。要「最近 7 天新冒出来的」才用 `demand/github-skill-search.mjs --mode recent`（按 push 时间排，`find-skills` 给不了时间序） |
| `tuner` | **暂不接** | 按 credit 计费的取数中转（转录、社媒、检索、抓取），检索与抓取能力已被 anysearch（匿名可用）、agent-reach（6 通道零配置）、[SERP 取数路线](seo-serp.md#serp-取数路线)覆盖。触发条件：这三条全部不可用，且用户已有 key |
| `autopilot` / `codex` | **不接（正交）** | 分别是任务编排、代码子代理，和网站增长正交，按各自触发词单独使用 |
| `backlink` / `opencli` | **已接入** | 它们是 rankup 的专项与底座，路由在 [`capability-map.md`](capability-map.md) §十、§十三和 [`playbooks/growth.md`](playbooks/growth.md)，不重复。小游戏相关见 [`game-sites.md`](game-sites.md) 顶部说明 |

## 四、取舍原则（下次有新 Skill 装进来时按这个判）

1. 先问「rankup 现在做不到什么」，不问「这个 Skill 能干什么」（后者永远回答「能干不少」，然后就接了）。
2. 重叠不等于该拒也不等于该接：要能写出一行分工，写不出「什么情况用它、什么情况用 rankup 自己的」就先别接。`find-skills` vs `github-skill-search.mjs`、`anysearch` vs `serp-query.mjs` 都是靠这一行留下的。
3. 同名是最大的陷阱：新 Skill 与 rankup 自带脚本或文档同名时，先在这里建一张对照表。
4. 和执行纪律冲突的一律拒：rankup 是「全权委托、直接做」，任何以「先问用户几个问题」开场的 Skill 都会把它带偏。
5. 接了就要登记：判定为「接」的必须同时进 [`capability-map.md`](capability-map.md) 的「兄弟 Skill 提供的能力」一节，否则对用户等于不存在。
6. 只点名真实存在的 Skill：本表与其他文档只路由到已安装的 Skill，缺了用 `find-skills` 装；不把一台机器的状态写成规则（如「本机没有所以不要加载」）。
