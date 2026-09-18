# 调研流水线（预制 playbook）

**这个文件回答一件事：用户丢来一句模糊的话，从下一秒开始该跑哪几条命令、按什么顺序、哪些并行。**

`SKILL.md` 的总路由表是**索引**（一句话 → 哪一段 → 哪个文件），
[`capability-map.md`](../capability-map.md) 是**底账**（有哪些能力），
[`research-checklist.md`](../research-checklist.md) 是**验收单**（跑完了没有，不是执行顺序）。
三者都不告诉你「先跑哪个、再跑哪个、谁能并行」——那是本文件。

读完本文件里对应的一节，**不需要再读第二个文档就能开跑**。判读环节才回去读判据文档。

## 怎么用

1. 用户开口 → 进 [P0 分流器](#p0--分流器只看他交给你的是什么)，**按输入分流，不问问题**。
2. 落到 P1 / P2 / P4 中的一条 → 跑它的 [阶段 0](#阶段-0-开工前-30-秒每条流水线都以它开头)，再照着阶段表往下走。
3. 每个阶段表的列固定是：**阶段 | 并行/串行 | 跑什么 | 拿到什么 | 卡住了怎么办**。
4. 「并行」= **一条消息里派多个 sub agent**（`discipline.md` 执行纪律硬性要求）。
   「串行」= 上一阶段的产出是这一阶段的输入，或者它是配额站（见下方铁律三）。

**旧编号对照**（3.0 之前的项目笔记里会出现）：旧 P2「这个词能不能做」与旧 P3「扩词」
已合并成本文件的 **P2 词根调研**——用户给的任何词都是词根，「能不能做」与「扩成树」是同一条流水线的前后段，不是两条路。

### 路径变量（每个 sub agent 的 prompt 里都要带上这两行）

```bash
RANKUP=~/.agents/skills/rankup        # 本仓库开发时 = <repo>/rankup
BACKLINK=~/.agents/skills/backlink    # 本仓库开发时 = <repo>/backlink
```

**为什么必须写全路径**：Semrush / Similarweb / Tools Share 那一组脚本住在
`$BACKLINK/scripts/`，**不在 rankup 里**。`research-checklist.md` 里的命令已带 `backlink/scripts/` 前缀，
但旧项目笔记里仍有裸文件名（`semrush-keyword.mjs`），照抄会 `MODULE_NOT_FOUND`。

---

## 四条贯穿全部流水线的铁律

| # | 铁律 | 违反后长什么样 |
|---|---|---|
| 1 | **脚本只采集，判决由你下。** 2026-08-30 三波重构后，`revenue-site-audit` 不再出 verdict、`site-network` 不再出 strength、`keyword-value` 不再出 low/normal/high、`similarweb-query` 的 `belowFloor` 已改名 `noDataTextObserved`（观测事实，不是判决）。新脚本 `suggest.mjs` 同样不去重不打分。 | 把脚本某个字段当结论抄进报告，而那个字段现在只是「页面上写了一句话」 |
| 2 | **看到 0 条或空表，先开 `manifest.json`。** 落点 `.rankup/evidence/demand/<脚本>-<时间戳>/`。`sources` 里有任何一条非 `ok`，这次运行就不能当「真没需求」的证据；全 `ok` 且 `rawCount:0` 才允许读成真空态。`suggest.mjs` 里失败引擎是 `null` 不是 `[]`，就是为了让这两种情况长得不一样。 | 429 / CAPTCHA / 改版 / 超时全都产出 0 条，被写成「这个方向没人做」 |
| 3 | **一个配额工具只许有一个采集器。** Semrush / Similarweb 会话名固定（`semrush-nav` / `similarweb-nav`），**不要传 `--session`**；因此**同一时刻只能有一个 sub agent 在跑面板**。零配额源可以随便并行。 | 三个 agent 同时开 Similarweb → 触发上限，三个都拿不到数，且不报错 |
| 4 | **哥飞 AI（SEO Agent）是必用的验证工具，不是可选步骤。** 调研结论涉及搜索量判断时，必须用 `gefei-ask.mjs` 向 SEO Agent 交叉验证关键词的月搜索量（Google Ads 级精度，2026-09-04 实测）。**派 sub agent 跑调研时，brief 里必须包含这一步的完整命令。** 它背后有无数知识库和工具可以使用，可以当成一个 subagent 使用——不只是查搜索量，还能审站、查竞品、做定性分析。**本机未配置 `SEO_WEBCAFE_COOKIE`，统一指定用 `gefei-ask.mjs`**（走 OpenCLI 驱动已登录 Chrome 问哥飞 SEO Agent，全程不碰凭据）；只有当会话 Cookie 已经存进 `SEO_WEBCAFE_COOKIE` 时，才用 `seo-webcafe.mjs chat` 的纯 HTTP 路径省去开浏览器。详见 [`seo-webcafe.md`](../seo-webcafe.md)「SEO Agent」与「两条取答路径怎么选」。 | Wave5 全程未使用交叉验证，导致搜索量数据只有 Semrush 单一来源，且多个小语种词 Semrush 返回 metrics_unavailable |

---

## 五个取数动作与编排（探索循环）

**目标函数**：调研要找的是「同一个需求下，更大、更容易打、这个产品能承接」的关键词集合，不是给用户
扔来的那个种子词判生死。种子词只是入口——上溯到用户真正要完成的任务、相邻任务、同一任务的替代
说法、上位词/下位词，是预期中的正常路径，不是跑偏。**只在种子词上换前后缀、换修饰语反复取量，是这
套流程里最贵的一种原地打转。**

**五个取数动作**：

| 动作 | 回答什么 | 用哪些现成脚本/通道 | 配额档 | 产出 |
|---|---|---|---|---|
| **词→词** | 这个说法还有哪些近义/变体/上下位表达 | `demand/suggest.mjs`（下拉联想）· `demand/word-roots.mjs expand`（模板扩展）· `$BACKLINK/similarweb-keywords.mjs --tab relatedKeywords`（面板相关词）· `gt.py related`（Trends rising）· 词序变体（人工，见「AI/App 组合扩词」同款手法） | 前四项零配额，面板那项配额 | 更多候选词（仍是候选串，未取量） |
| **词→问题** | 用户不知道产品名时怎么描述这个需求 | `demand/serp-query.mjs "<词>" --expand`（拿 `peopleAlsoAsk` + `relatedSearches`，需 `SERPER_API_KEY`）· `$BACKLINK/similarweb-keywords.mjs --tab questions`（问题查询）· `demand/suggest.mjs "<疑问词> <词>"`（人工拼问句前缀）· `demand/reddit-wishes.mjs` / `demand/hn-signals.mjs` / `/agent-reach`（社区原话） | `--expand` 与面板配额，其余零配额 | 问题句清单——**问题→数据→词**：把问题句拿去社区/面板核对讨论量与真实措辞，再从原话里提炼新词根回灌词池，不是问完就完事 |
| **词→站** | 这个词现在被谁占着、以什么页面类型 | 阶段 1 人眼实勘（最重要，不可替代）· `demand/serp-query.mjs "<词>" --json`（结构化 SERP，需 `SERPER_API_KEY`）· `seo-webcafe.mjs serp --keyword "<词>"`（无 key 时退路，计 1） | 人眼零配额，二手接口计额 | 前十域名清单 + 页面类型 |
| **站→词** | 这个站在打哪些词、怎么称呼这个需求 | `$BACKLINK/semrush-report.mjs --report organic-positions --domain <站> --db <db>`（排名词）· `demand/sitemap-diff.mjs --domain <站> --all --slug-words --top-words 40`（slug 词频）· `seo-webcafe.mjs mineSeed --input <站URL>`（不计配额）· `demand/aitdk-lookup.mjs <站>`（核心搜索词，每域 1 配额）· `seo-audit.mjs <url1> <url2> … --density-only`（页面高频词） | sitemap-diff/seo-audit/mineSeed 零配额，其余配额 | 新词根（很可能不含原种子字面串） |
| **站→站** | 还有哪些站在做同一件事 | `$BACKLINK/similarweb-query.mjs --domain <站> --report similar-sites`· `demand/site-network.mjs --domain <站> --confirm --max 25`（零配额但慢）· `semrush-overview.mjs --domain <站> --db <db>` 读 `organicCompetitors` 字段（页面「主要自然搜索竞争对手」区块）· SERP 共现域名（词→站已采集的结果里重复出现的域名，不需要新脚本） | site-network/共现域名零配额，其余配额 | 新站清单，回「站→词」 |

脚本能力据实标注，不存在的没有写进上表：**Semrush 没有独立的「关键词 → 排名域名列表」报表**，
词→站只能靠 SERP 通道（`serp-query.mjs` / `seo-webcafe.mjs serp` / 人眼），不冒称有等效面板报表；
上表每个脚本与参数已逐个用 `--help` 或读源码核实真实存在。

**几套编排**（不是唯一顺序，起手信息决定先跑哪套）：

| 起手有什么 | 动作顺序 | 对应现有流水线 |
|---|---|---|
| ① **有词根**（默认，「找个 xxx 关键词需求」走这条） | 词→站（亲眼看种子词 SERP，记页面类型与域名）→ 词→词浅扩一层（零配额，可与词→站同批并行发起，但取舍判断要等看过 SERP 之后）→ 站→词（对 SERP 里 3–5 个专门做这个需求的站反查）→ 站→站（从这些站跳到同类站）→ 再站→词 → 合并去重、与种子树做差集 → 对差集里的新词根做第二层词→词 → 才进阶段 3 取量/KD/CPC → 阶段 4 筛子 → 阶段 5 社区 → 阶段 6 意图 → 阶段 7 折成钱 | 阶段 1–8 全程，只是在阶段 2 之前插入了站→词/站→站的往返 |
| ② **问题驱动**（用户话里全是「怎么才能……」，没有一个现成的词） | 词→问题 → 问题→社区原话与数据 → 原话→词 → 并回① | 问题→词补进阶段 2 的词池，之后走① |
| ③ **有域名**（别人的站，反查它在打什么） | 站→词 → 站→站 → 站→词 → 词→站回核 SERP | 对应 P4，反查出的头部词当词根再交 P2（P4 阶段 8） |
| ④ **什么都没有** | P1 榜单/候选池 → 站→词，选中候选后并回③ | 对应 P1 之后转 P2 |
| ⑤ **非英语市场** | [阶段 0.7 开工卡](#阶段-07--非英语市场开工卡目标市场非英语时必填) → 本地 SERP 词→站 → 本地站→词（2e）→ [三关](#小语种候选词三关与本地竞品取词) → 并回① | 阶段 0.7 + 2e，过三关后回① |

两条不变约束：**先广后深**——五个动作各跑过一轮、词池撑开之后才花配额取量/KD/CPC，不要在还没换过
动作时就急着精测；**先看 SERP 再看数**——词→站永远排在站→词/站→站之前，判据同[铁律一](#四条贯穿全部流水线的铁律)
与阶段 1「顺序固定：先搜再扩再取量」。**词→词的零配额联想可以与词→站（阶段 1 人眼实勘）同一批
并行发起，但在对联想结果做任何取舍判断之前，必须已经看过种子词本身的 SERP**——先扩后看会让「看
着像有戏」的联想词提前污染判断，等看到 SERP 才发现首页全是另一种意图。零配额动作可以并行发起，
面板动作串行独占（见铁律三）。

**探索广度闸（防牛角尖，硬规则）**：进入阶段 4 筛子、或对任何候选下「能做/不能做」结论之前，必须
同时满足：

| # | 条件 |
|---|---|
| 1 | 五个动作**每个至少跑过一轮**；某个动作确实不适用（例如没有域名可反查），写明原因，不能悄悄跳过 |
| 2 | 词池里必须出现**至少一个不含种子字面串的候选词根**（来自站→词 / 站→站 / 问题→词）；一个都没有，判定仍在原地打转，**不许下任何结论** |
| 3 | **强制切换触发器可审计**：探索日志里**每一轮都有触发器一栏的记录**（某一轮扩出来的新词全是种子的前后缀/修饰语变体，或候选普遍高竞争低量，即为触发）；且**不存在「已触发-未换动作」而没有附原因的行**——触发了不换动作必须写清为什么，不能沉默地继续在同一个种子上换修饰词 |

这道闸是[「否决前必须反查」](#否决前必须反查只看种子词判不做是禁止的)与[阶段 0.6](#阶段-06--词根说法不确定时先站找词新兴方向必跑)
的推广，不是第三条平行规则：那两条把"先站找词"限定在"新兴方向"或"要下否决判断"这两个特例场景才
触发；本闸把它提升为**默认路径的必经步骤**——不管候选是不是新兴方向、不管这一轮是不是要下否决结论，
只要还没做到上面三条，就不能收敛。

**本 playbook 裁定，直接纠正用户报告的失败形态**：agent 拿到一个词根后只在这个词根上换后缀取量，
不知道用词找词、词找站、站找词、站找站，结果停在一个片面的词范围里，漏掉更大、更容易的流量。这道
闸门是[「否决前必须反查」](#否决前必须反查只看种子词判不做是禁止的)那组【实测】站找词/词找站对照
实验（单靠种子词估出的盘子可以比反查后小一个数量级以上）的推广，不是另一组新证据——那组案例证明
的是「反查能纠正判断」，本节把「反查」从「下结论前才做一次」提前到「默认编排里每轮都做」。

**收敛条件**：每轮记一行探索日志（动作 | 输入 | 新增词根数 | 新增站数 | **触发器** | 备注），写进调研
报告第 3 节。**触发器**取值三选一：`未触发` / `已触发-已换动作`（写清换到了哪个动作）/ `已触发-未换动作`
（必须附原因，不许空着）。
**饱和口径**：连续两个不同动作的新增都低于本轮词池的 10% 且没有新的非种子词根，才算探索饱和，可以
转阶段 3；站跳最多两跳（站→站只做两层，不无限点下去）；探索循环本身最多三轮（一轮 = 五个动作各跑
一次）。**这与阶段 2「整棵树最多两层」不是同一条规则、不互相打架**：两层上限约束的是单个词根往下的
词→词深度，探索循环的三轮上限约束的是横向换词根、换动作的轮数——一棵树扩到两层就停，不代表探索
循环也该停，可能第二轮探索换出的新词根还没扩过树。

**三轮跑满仍不满足广度闸条件 2**（词池里没有任何不含种子字面串的候选词根）时，如实记录「该赛道
词根高度单一，五个动作已各跑三轮，附探索日志」，允许进入阶段 4；但裁决只能标**证据不足/未验证**，
**不得据此给出「不能做」的否定结论**——三轮跑不出非种子词根，证明的是「没找到」，不是「不存在」。

---

## 阶段 0 开工前 30 秒（每条流水线都以它开头）

**串行，主线自己跑，不派 agent。** 30 秒，决定后面整场调研的规模。

```bash
# ⓪ 先读项目记忆，别把上一轮 pass 掉的东西当新点子（没有 .rankup/ 的裸调研跳过这步）
grep -i "<词根>" .rankup/rejected.md .rankup/decisions.md .rankup/keywords.md 2>/dev/null
ls .rankup/research/ 2>/dev/null | grep -i "<词根>"     # 同词根有旧报告先读结论，再决定重跑哪几步

# ① seo.web.cafe 档位（脚本会自动把配额打在第一行；档位以脚本打印为准，不写死）
# `kd`/`serp`/`audit`/`money` 等命令默认经 OpenCLI 驱动本机已登录的 Chrome 跑登录/VIP 档，
# 游客 10/日只在 OpenCLI 不可用或显式 --guest 时出现——出现了就是降级，别当成默认额度规划
node $RANKUP/scripts/seo-webcafe.mjs tools 2>&1 | head -3

# ② 有哪些钥匙（决定哪些脚本今天能跑）
cut -d= -f1 $RANKUP/.env 2>/dev/null; env | grep -oE 'SERPER_API_KEY|GITHUB_TOKEN|GH_TOKEN|PRODUCTHUNT_TOKEN|REDDIT_CLIENT_ID|IGDB_CLIENT_ID|TABAPI_KEY'

# ③ 面板节点（只在这一轮确实要用 Semrush/Similarweb 时才跑，它自己不耗配额）
node $BACKLINK/scripts/tools-share-node.mjs list --tool semrush
node $BACKLINK/scripts/tools-share-node.mjs list --tool similarweb
```

**⓪ 命中否决清单怎么办（只有两种）**：直接跳过并在报告开头「已否决对照」段引用那一行；或者写明
「复活：<rejected.md 里的复活条件> 已于 <日期> 满足，证据 <链接>」再继续。**不允许默默重跑一遍然后得出和上次相反的结论**——
上次 pass 掉往往是因为意图撞词、量归了别的意思、或者商业上折不成钱，这些不会因为换了一天跑就变。
调研结束时，本轮 pass 掉的每个词/方向都要进 `rejected.md`（对象 / 类型 / 日期 / 一句理由 / 复活条件 / 证据链接），
只写「不做」不写理由的不算——下一轮的自己就是那个会重新捡起来的人。

**为什么是第一个动作**：2026-08-22 真实事故——整场调研按「匿名 10 次/日」规划、省着用、
少测 4 个词、报告写成「配额耗尽无法验证」，账号其实是 VIP 500/日、当天只用了 66 次。

**钥匙缺失时的降级路线（照抄，不要现想）**：

| 缺的钥匙 | 谁受影响 | 换成什么 |
|---|---|---|
| `SERPER_API_KEY` | `demand/serp-query.mjs` 完全跑不了 | `seo-webcafe.mjs serp --keyword "<词>"`（计 1 配额）；盘面构成仍以 P2 阶段 1 的人眼实勘为准 |
| `GITHUB_TOKEN` | `github-skill-search --mode code/recent` 不可用 | `--mode repo`（无 token 可跑）；`github-trending --source trending` 不受影响 |
| `PRODUCTHUNT_TOKEN` | 无 | `boards.mjs producthunt` 自动降级浏览器路径，**浏览器路径本来就更全** |
| `REDDIT_CLIENT_ID` | `reddit-wishes` 没有 score | 自动降级 RSS，能跑但慢（`--delay` 别低于 6000）；本机 Chrome 登录了 Reddit 时 auto 链会先走 opencli，全字段 |
| `IGDB_CLIENT_ID` | `game-newtitles --source igdb` | 换 `--source steam` / `steam-featured` / `itch` / `poki` |
| `TABAPI_KEY` | 无 | `aitdk-lookup` 默认 `--provider webcafe`，免费（但吃 seo.web.cafe 共享配额） |

**`suggest.mjs`、`word-roots.mjs`、`keyword-value.mjs`、`gt.py`、`seo-webcafe.mjs kgr/money` 不需要任何钥匙**——扩树与折算那半永远能跑。

**Similarweb / Semrush 的配额读数只在面板启动那一次刷新**，之后会话复用就不再刷新。
所以整场调研要用多少次面板，必须在阶段 0 定死，不能边跑边加。

---

## App 市场验证分支

阶段 0 先记录拟交付平台、分发方式、国家/语种。产品形态不限，包括macOS、iOS、iPad、网站/SaaS；不做 Android App，但可读其数据作参考。P1 得到 App 候选、P2 收到 App 词根、P4 收到商店链接或原生竞品时，均进入本分支。不是等网页量通过才进入。

1. 保留公开 Google/Bing 搜索，核查任务表达、教程、竞品和网页获客；若宣称网页搜索量或SEO可行，仍完整做 P2 的量/KD/Trends/反查。**低网页搜索量、Trends零值或网站流量未达阈值，不能单独否决 App 市场**；只裁决该网页获客假设。
2. 识别同国家、设备和分发渠道的3–5个竞品，按 [`demand-sources.md` App证据表](../demand-sources.md#app-市场证据与原生分发) 逐项记录：商店搜索、榜单历史、下载估计、价格/IAP、收入、评论增量、使用/留存。公开数据与自有后台分列；缺项记未知，不能估成零。
3. 先用现成榜单/评论脚本、公开商店页与官方文档；历史和下载/收入估计仅用真实有权限的提供方。没有现成脚本不伪造API能力，按OpenCLI与agent-reach既有路线读取可访问页面。Mac App Store与iOS不同库，macOS直销另核支付/下载/激活/留存，不能借iOS或Android估计替代。
4. 至少两类独立证据支持同一任务；榜单、评分数、价格都不是收入，下载也不是活跃或留存。不能拿评论数乘一个比例声称真实安装；自有留存须有同期 cohort 分母和观测窗口。尚未上线时自有留存记N/A，竞品留存未知照记，后续小样本验证，不要求先有自家后台才准调研。只找到微额付费与单日榜单仍是RESEARCH，不能判已验证大市场。
5. 输出“任务→平台/分发→市场证据→收费方式→获客假设→缺口/继续条件”，与Web侧结论并列。阶段2再选形态，原生不强制套网站组件/Cloudflare部署。

## P0 · 分流器：只看他交给你的是什么

### 触发

「做个研究」「帮我调研一下」「调研一下这个关键词」「看看有什么能做的」「研究一下这块」「随便挖挖」

### 产出

一次分流判断 + 直接进入 P1 / P2 / P4 中的一条，**同一轮对话内就开始跑阶段 0**。
不产出「请问您想……」的选项清单。

### 分流规则：只看输入，三种形态

**唯一判据**：用户那句话里**他交给你的东西**是什么。他说出口的名词（「关键词」「长尾词」「赛道」）
是他要的结果，不是分流依据。这张表与 [`INDEX.md`](INDEX.md)「选哪条」表、`SKILL.md` 段 1 **必须三处一致**；
读到不一致，以本表为准并当场把另外两处改齐。

| 用户交给你的输入 | 直接去 | 不要问 |
|---|---|---|
| **一个词**——不管他叫它「关键词」「词根」「这个词」「方向」（"kd 这个词能做吗"、"调研一下 clipboard history 这个关键词"、"围绕 converter 挖长尾"、"想做个 PDF 转换的站"、"找个 PDF 转换的关键词需求"） | [P2 词根调研](#p2--词根调研这个词能不能做扩成树)，按[五个取数动作与编排](#五个取数动作与编排探索循环)编排①全自动跑，不只在这一个词上换后缀 | 别问"您想了解哪方面"——先搜、再扩树 |
| **别人的一个域名 / 竞品 / 帖子链接**（"这站月入 5k 真的吗"、"查查这个站"） | [P4](#p4--竞品调研--反查谁在赚钱) | 别问"要查哪些指标"——四件套全跑 |
| **什么都没有**（"不知道做什么"、"最近有什么能做的"、"帮我调研下关键词"——句子里一个词都没有） | [P1](#p1--挖需求--找方向--不知道做什么) | — |

**用户给的任何词都是词根，不是关键词。** 他说「调研一下这个关键词」，手里那个词依然是词根：
第一步拿它直接搜，第二步开枝散叶扩成树。**不存在「只查这一个词的 KD 然后回答能不能做」这条路**——
单个词的量和难度回答不了「这棵树值不值得进」。

#### 三种最容易判反的形态

| 用户原话 | 他给了什么 | 落点 | 为什么不是另一条 |
|---|---|---|---|
| 「**帮我调研下关键词**」「找几个关键词」（句子里没有具体的词） | **什么都没有** | **P1** | 「关键词」是他要的产出。P1 跑出候选后，每个候选再进 P2 |
| 「**研究下长尾词**」「帮我扩词」「我这站还能做什么词」（没给词根） | **一个扩词动作** | **P2**，从 [阶段 0.5](#阶段-05--词根从哪来没给词根时必跑) 反推词根 | 不是 P1：他已经锁定「在既有盘子里往外扩」。**没给词根不构成回退到 P1 的理由** |
| 「**review 一下我这个网站**」 | **他自己的站** | 不在本文件——走 [`site-review.md`](site-review.md) 第一节 | 不是 P4：P4 是反查**别人**的站；这句要的是体检不是竞品情报 |

**共同的错误形状**：因为「他没给我 X」就退回去问一句。
**没给 X 时的正确动作是去把 X 挖出来**——P2 阶段 0.5 和 site-review 阶段 0.0 就是为此存在的。

### 只有一个问题值得问，且只在最后一行才问

> **「有没有已经想好的方向、词根或者感兴趣的领域？有的话给我一个；没有的话我直接开跑。」**

**问法纪律**：这句话和阶段 0 的自检**同一条消息发出**，不等回答就开始跑阶段 0 和 P1 的第一小时子集。
用户回了就切到 P2，没回就沿 P1 跑下去。**不许把这个问题当阻塞点**——
`discipline.md` 执行纪律：「不请示、不确认、不汇报选项」。

### 收尾

分流结论一行记进 `.rankup/decisions.md`：走了哪条 playbook、依据是用户话里的哪个信息。

---

## P1 · 挖需求 / 找方向 / 不知道做什么

### 触发

「不知道做什么」「找几个关键词」「挖点需求」「最近有什么能做的」「找个新方向」
「挖个新词的工具站」「有什么能做的方向」「找选题」「市场探测」「选品调研」

### 产出

1. `.rankup/decisions.md` —— 1–3 个候选方向，每个带：主词 + 支撑词矩阵（KD / 月搜 / CPC / SERP 盘面摘要）、竞品真实流量（Similarweb + Semrush **各标口径**）、收入估算区间、开发复杂度、量化的继续/停止标准。
2. `.rankup/keywords.md` —— 候选词表，每行带来源脚本 + 日期。
3. `.rankup/checks.md` —— [`research-checklist.md`](../research-checklist.md) 那张检查矩阵，逐项打勾。
4. **被排除的方向 + 排除理由（带数据）** 和 **数据局限性声明**（哪些没取到、为什么）——这两项不是可选的，见 research-checklist 第九节。

### 流水线

候选池扩容同样按[「五个取数动作与编排」](#五个取数动作与编排探索循环)的编排④（什么都没有）跑：
从榜单候选域名做站→词，不要只在某一个候选词根上换后缀。

#### 第一小时最小可执行子集（面对 24 个脚本不要发呆，先跑这 6 个）

**全部零配额、零登录、零钥匙**，可以在**一条消息里派 6 个 sub agent 并行**。

| 阶段 | 并行/串行 | 跑什么 | 拿到什么 | 卡住了怎么办 |
|---|---|---|---|---|
| 1a | **并行 A** | `node $RANKUP/scripts/demand/stripe-referring.mjs top --new-only --limit 40 --json --out /tmp/r/stripe.json` | 本月**新进榜**的 Stripe 引荐域名 = 最强的「新机会」信号 | 不计配额，几乎不会失败；空了看 `months` 子命令确认榜单月份 |
| 1b | **并行 A** | `node $RANKUP/scripts/demand/boards.mjs trustmrr --board growth --limit 40 --json --out /tmp/r/mrr.json`<br>`node $RANKUP/scripts/demand/boards.mjs traffic-cv --type traffic --tab new --json --out /tmp/r/tcv.json` | TrustMRR 是 **Stripe 实连**（唯一能当数字用的收入源）；traffic.cv 是定性信号 | 需真实浏览器过 CF 质询，不需登录。失败带 `--keep-open` 保住现场 |
| 1c | **并行 A** | `node $RANKUP/scripts/demand/boards.mjs taaft --board requests-top --pages 2 --json --out /tmp/r/wish.json` | 许愿区**按票数排**——真实需求信号最强的一档 | 同上，CF 质询 |
| 1d | **并行 A** | `node $RANKUP/scripts/demand/reddit-wishes.mjs --subreddit SaaS,startups,SideProject,Entrepreneur --time month --limit 40 --json --out /tmp/r/reddit.json` | 用户**原话**（可直接当页面标题用） | 没 token 会走 RSS，`--delay` 别低于 6000，否则 429 |
| 1e | **并行 A** | `node $RANKUP/scripts/demand/hn-signals.mjs --mode ask --days 14 --limit 40 --json --out /tmp/r/hn.json`<br>`node $RANKUP/scripts/demand/github-trending.mjs --since weekly --limit 30 --json --out /tmp/r/gh.json` | 痛点讨论 + 唯一公开的 star 增速信号 | HN 走 Algolia，稳；GitHub trending 是公开 HTML |
| 1f | **并行 A** | `/anysearch` → `python3 ~/.agents/skills/anysearch/scripts/anysearch_cli.py batch_search --query "site:turbo0.com new tools" --query "huggingface trending spaces this week" --query "indie hackers revenue milestone 2026" --max_results 10` | 覆盖 **capability-map「手工源」表**里 turbo0 / IndieHackers / HuggingFace Trending / Arena.ai 那几行——它们**没有脚本**，此前只能靠人 | 匿名可跑（已实测）；要更高频率再配 `ANYSEARCH_API_KEY` |

**合流（串行，主线做）**：

```bash
mkdir -p /tmp/r && cat /tmp/r/*.json | jq -r '..|.domain? // empty' | sort -u > /tmp/r/candidates.txt
wc -l /tmp/r/candidates.txt
```

#### 第二小时起：候选池 → 域名画像 → 阈值初筛

| 阶段 | 并行/串行 | 跑什么 | 拿到什么 | 卡住了怎么办 |
|---|---|---|---|---|
| 2 | **串行**（吃 seo.web.cafe 共享配额） | `node $RANKUP/scripts/demand/aitdk-lookup.mjs --file /tmp/r/candidates.txt --out /tmp/r/profiles.jsonl --limit 60` | 每个域名的**注册日期 / 站龄 / 月访问 / 流量结构 / DR / 核心搜索词** | 带 `✗ HTTP 429/403` 的行 = 配额耗尽或被挡，**不是「该站没数据」**。加 `--via browser` 换高档配额，或次日重跑（`.jsonl` 可续跑，已取到的会跳过） |
| 3 | 串行，主线判读，**不跑脚本** | 对 `/tmp/r/profiles.jsonl` 套 [`demand-discovery.md`](../experiences/demand-discovery.md)「原帖给的阈值」：注册 <1 年 / 月访问 >3,000 / 搜索占比 >20% / 直接访问占比 >20% | 通常 60 个域名剩 0–2 个（**实测命中率约 300:1**，剩 0 个是正常结果，不是失败） | 剩 0 个 → 回阶段 1 换榜单源再来一轮，**不要放宽阈值**。阈值是可调的，但调之前要写明为什么调 |

#### 第三段：入选候选逐个走验证链路 → 进 P2

| 阶段 | 并行/串行 | 跑什么 | 拿到什么 | 卡住了怎么办 |
|---|---|---|---|---|
| 4 | **并行 B**（零配额那半） | 每个入选域名派一个 agent：<br>`node $RANKUP/scripts/demand/sitemap-diff.mjs --domain <域名> --all --slug-words --top-words 40`<br>`node $RANKUP/scripts/demand/site-network.mjs --domain <域名> --confirm --max 10 --json` | 它铺了哪些词族（slug 词频）、它背后还有哪些兄弟站 | `site-network` 空结果读成「这条路没找到」而不是「它没有兄弟站」——实测某组 10 个兄弟站没有一个共享指纹，绑住它们的是同一个 `utm_source` |
| 5 | **串行 · 独占面板**（铁律三） | **一个** agent 顺序跑完全部入选域名：<br>`node $BACKLINK/scripts/similarweb-query.mjs --domain <d> --report performance --out sw-<d>.json`<br>`node $BACKLINK/scripts/semrush-traffic.mjs --domain <d> --out semt-<d>.json`（**总访问口径，用来和上一行并排**）<br>`node $BACKLINK/scripts/semrush-overview.mjs --domain <d> --db <目标国> --out sem-<d>.json`（自然搜索口径，**不能和总访问裸比**） | 真实总访问、渠道构成 / 两家的总访问口径互证 / 单国家库自然流量 | `stable:false` 会直接抛错而不是给最后一次读数（**静默的错数比显式超时坏**）。失败前脚本已 `captureScene` 落截图+DOM 进 `--evidence-dir`，先开现场再下结论 |
| 6 | 与 5 并行（不同工具，不冲突） | `python3 $RANKUP/scripts/gt.py compare "<词1>" "<词2>" --geo <国> --time 12m` | 方向在涨还是在跌 | **全组连坐**：compare 里有一个词太冷，**整组**返回「没有数据」。处理顺序：先跑必然有量的词 → 逐个单跑 → 只把有量的进 compare。一次最多 5 个词 |
| 7 | 串行，本地零配额 | `node $RANKUP/scripts/seo-webcafe.mjs money --income 1000 --kws 5 --kd 30` | 目标收入需要多少 UV / 日搜索量 / 外链投入 / ROI | 纯本地计算，不会失败 |
| 8 | 串行 | 把每个存活候选的**主词当词根**交给 [P2](#p2--词根调研这个词能不能做扩成树) 走完整流水线 | 立项 / 否决 | — |

### 判读（每个阶段的结果对照哪份文档的哪一节）

| 阶段 | 判据在 |
|---|---|
| 1a/1b 收入信号 | [`demand-sources.md`](../demand-sources.md) 二「收入数字该信谁」：**TrustMRR 是 Stripe 实连（能当数字用），traffic.cv 是定性信号，Toolify 只说明「在收钱」**。三家域名集合几乎不相交，是互补候选池 |
| 1c/1d 用户原话 | [`experiences/demand-discovery.md`](../experiences/demand-discovery.md) 四·3「许愿句式」+ 四·2 高价值关键句（最值钱的一句是 `"I love this extension, but..."`） |
| 2/3 域名画像与阈值 | [`demand-sources.md`](../demand-sources.md) 十「常用的筛选阈值：判据在裁定集」→ [`demand-discovery.md`](../experiences/demand-discovery.md)；②·五「低 DR 站先查域名年龄」——**年龄 9–18 个月的高流量站是最强信号；<6 个月的低流量什么都不说明**（还在蜜月期） |
| 4 站群 | [`demand-sources.md`](../demand-sources.md) 九·二那张 strong/medium/weak 指纹表（**那是给你的判读指引，不是脚本输出**）。价值在「哪几个做成了、哪几个没跑起来」，后者才是机会 |
| 5 两个面板打架 | [`demand-sources.md`](../demand-sources.md) **②·六·四**：先拉排名词分布再决定信不信总数。第一大词占比 <20% 可信；**>50% 且位次 #5–#10 → 按高估 4–13 倍处理，以面板为准**；只有一套数时标「未验证」 |
| 6 趋势 | [`trends.md`](../trends.md) 〇「0-100 是组内归一化，必须双锚」——实测两个锚点系数差 1.33 倍，**Trends 相对刻度约 ±30% 失真，单锚必须报区间** |
| 7 折成钱 | [`demand-sources.md`](../demand-sources.md) **十·五**：低进入门槛恰恰是坏消息（没有护城河）；新进入者时间线在**加速**要读成「淘金潮末段」 |
| 元规则 | [`experiences/demand-discovery.md`](../experiences/demand-discovery.md) 〇「取数失败会伪装成一个否定答案」——**只有零需要被证明是零**：决定生死的零，必须换一种调用方式复查到两次一致 |

### 省配额

| 档位 | 这条链路里的谁 | 代价 |
|---|---|---|
| **零配额，放开跑** | 1a stripe-referring · 1e hn-signals / github-trending · 1f anysearch · 4 sitemap-diff / site-network · 6 gt.py · 7 money · `seo-webcafe.mjs kgr/string/money/email` | 只花时间。**并行度只受机器限制** |
| **零配额但要真浏览器**（过反爬，不需登录） | 1b boards trustmrr/traffic-cv · 1c taaft · reviews-mine 的 trustpilot/g2/capterra · chrome-stats | 每个源一个**描述性会话名**，跑完 `opencli browser <session> close`。sub agent 退出前必须显式关 |
| **吃 seo.web.cafe 共享池**（档位以阶段 0 脚本打印为准） | 2 aitdk-lookup（每域 1）· `kd`（每词 1，7 天缓存内免费）· `serp`（每次 1）· `payment-referrers serp`（每查询 1） | **整场规模在阶段 0 定死**。`--batch` 走保险丝间隔 |
| **面板配额，一次一个采集器** | 5 similarweb-query / semrush-overview / semrush-report / similarweb-keywords | 会话名固定，**不许并行**。`similarweb-batch` 单域 6–10 秒，可续跑 |
| **要钱的** | `aitdk-lookup --provider tabapi`（按 credit）· `serp-query`（serper 付费额度） | 有免费替代就别用：aitdk 默认 provider 是免费的 webcafe |

### 收尾

- 候选词表 → `.rankup/keywords.md`（每行带来源脚本 + 日期 + 引擎/国家）
- 方向级结论、排除理由、数据局限性 → `.rankup/decisions.md`
- [`research-checklist.md`](../research-checklist.md) 的检查矩阵复制进 `.rankup/checks.md` 并逐项打勾：
  **全部必做项 + 全部应做项 + 至少 3 个按需项**打完才算调研完成
- 证据目录留在 `.rankup/evidence/demand/`，**不要清理**——manifest 是下一轮判读的唯一依据

---

## P2 · 词根调研：这个词能不能做、扩成树

### 触发

「这个词能不能做」「调研一下这个关键词」「这词难不难」「值不值得进」「KD 才 12，能做吗」
「我想做个 XX 的站，行吗」「围绕 XX 挖点词」「帮我扩词」「研究一下长尾词」「我只有一个词根」
「这批词还能再扩吗」「我这站还能做什么词」

### 产出

1. `.rankup/research/<词根>-<YYYY-MM-DD>.md` —— 这棵树的完整报告，固定八节（见收尾）：国家与语种 / SERP 页面类型 / 扩树（两层） / 量·KD·CPC 表 / 筛子结果 / 社区验证 / 意图核验 / 折成钱。
2. `.rankup/keywords.md` —— 存活叶子逐行：`词 | 月搜 | KD | CPC | 意图 | 层级(根/L1/L2) | 来源 | 日期 | 口径(db/gl/hl)`。
3. `.rankup/decisions.md` —— 一行裁决：**「能排上去」与「排上去能赚多少钱」分开回答**，附意图核验结论与社区验证结论。
4. 一个**按量加权的 CPC**（扩树前 / 扩树后各一个）——唯一能揭穿「盘子更大了」这个假好消息的数字。

### 为什么社区验证必做：数据平台的 28 天盲区

> 盲区有两条补法，都在阶段 5：**社区**（Reddit / X / YouTube / B 站近 14 天）与 **Google Trends 短时窗口**（`gt.py compare <词> --time 1d|4h|1h`，小时级曲线，见 [`trends.md`](../trends.md)「短时窗口」）。新词单独查，别和大词同框——会被归一化压成 0。

Semrush / Similarweb / seo.web.cafe 这些面板给的月量，是**过去 28–30 天的滚动窗口**，且还要再滞后几天才更新。
一个昨天在 X 上炸开、前天在 YouTube 出了十条教程的词，在面板上**要么是 0，要么是上个月的老量**——
面板读不到「正在起来」。用户原话：「昨天火的词看不到」。

所以这条流水线里第 5 步（社区验证）**不是可选的补充信号，是与面板取量并列的第二条腿**：
面板回答「过去一个月有多少人搜」，社区回答「这两周有没有大量人在讨论」。两条腿都跑完才允许下结论。
只跑面板，会系统性地错过所有新起的词——而新起的词恰恰是新站唯一能抢到的。

### 否决前必须反查：只看种子词判「不做」是禁止的

> 阶段 4 的「月量太低 → 否」不能只用词根与种子词自己的量下判断。任何方向在被判「不做」之前，
> 必须先跑一次反查双腿：**站找词**——找 6–10 个同类站，用 Similarweb（总流量、搜索占比）与
> Semrush organic positions（真实排位词、KD、流量占比）汇出这个赛道真正带流量的词清单，标出
> 免费小工具词与内容长尾词；**词找站**——把汇出的前 15 个词反查 SERP 前十是谁、各站流量、是否
> 小团队，找 KD 低且被小站占着的词。搜索占比明显偏低（<30%）的站说明主要靠社媒/直接流量，SEO
> 这条路走不通；赛道真实盘子是反查汇出的长尾词总和，不是种子词之和。

**这条反查安全网不只挂在「量太少」这一个否决理由上。** 任何一道闸门要否决一个**说法本身不确定的
新兴候选**（调研者需要先调研才能确认该怎么称呼这个方向/能力）之前，都必须先完成一轮站找词反查——
不管这道闸门的否决理由是量太少、护城河不成立、获客不可行还是别的理由。业务判断（尤其护城河这类
定性判断）如果建立在调研者自己猜的一两个种子词之上、从没看过这个赛道真实关键词全貌，判断本身就是
残缺的，即使结论碰巧是对的。这条约束同样绑定 [`selection.md`](selection.md) 的七道闸门——不是只在
进入本文件阶段 4 才生效；[阶段 0.6](#阶段-06--词根说法不确定时先站找词新兴方向必跑) 是这条安全网在
扩树起点的前置版本，两者配合覆盖「扩树漏词」与「否决建立在残缺认知上」这同一个根因的两种表现形式。
这条反查安全网现在也是[「五个取数动作与编排」](#五个取数动作与编排探索循环)探索广度闸在阶段 4
否决点的具体应用——广度闸把「先站找词」从这里的特例场景，提升成了默认路径的必经步骤。

| 硬规则 | 为什么 |
|---|---|
| 判「量太少、不做」前必须先完成站找词 + 词找站反查双腿，不许只凭词根/种子词自己的量下结论 | 【实测】站找词/词找站对照实验：同一方向，种子词法与反查法估出的盘子可以相差一个数量级以上，差异全在具体平台 + 具体场景的长尾词；也有方向反查后仍然小，说明反查能同时防止误杀与误留 |
| 说法不确定的新兴候选，在任何一道闸门被否决前都要先完成一轮站找词反查，不许仅凭调研者自己猜的种子词下否决判断 | 【实测】单次案例：某新兴方向候选在选品阶段被否决时，全程未反查该赛道已存在的站点真实措辞，否决判断建立在调研者自己临时猜测的 1–2 个候选词之上——单案例级别的流程缺口验证，非大规模统计结论 |

### 流水线

**默认按[「五个取数动作与编排」](#五个取数动作与编排探索循环)的编排①跑**：先看种子词的 SERP、
再浅扩一层（零配额，可与看 SERP 同批发起，取舍判断要等看过 SERP 之后）、反查专门做这个需求的站、
再从这些站跳到同类站，不要只在种子词字面串上换修饰语。

**顺序固定：先搜（阶段 1），再扩（阶段 2），再取量（阶段 3）。** 反过来先取量再看 SERP，
量会先入为主，意图核验就成了走过场（[`lifecycle.md`](../lifecycle.md) 段 1 · 1.2 的教训）。
**词根本身说法不确定（新兴方向，调研者需要先调研才能确认该怎么称呼）时，阶段 1 之前还要先跑
[阶段 0.6](#阶段-06--词根说法不确定时先站找词新兴方向必跑)**——先站找词把赛道真实措辞捞出来，
再让阶段 1（亲眼看 SERP）与阶段 2（扩树）以更完整的词池起步。

#### 阶段 0.5 · 词根从哪来（没给词根时必跑）

「研究下长尾词」「我这站还能做什么词」这类话里没有词根。**没给词根不是回退到 P1 的理由，也不是反问的理由**——
按下面的回退链把词根挖出来。**任何一档拿到 ≥3 个词根就停，进阶段 0。**前五档都不需要用户开口。

| 档 | 前提 | 跑什么 | 拿到什么 | 拿不到就下一档 |
|---|---|---|---|---|
| **a · 项目已有词表** | 在一个项目根里 | `test -f .rankup/keywords.md && head -80 .rankup/keywords.md` | 标「做」的那些词，直接就是词根；同时看到口径与日期 | 文件不存在 / 全是 ⬜ → b |
| **b · 项目定位** | `.rankup/` 存在 | `head -60 .rankup/PROJECT.md`；再 `head -40 .rankup/INDEX.md` | 定位与目标用户里的名词短语就是第一版词根 | `.rankup/` 不存在 → c |
| **c · 站点自己在打什么词**（**主力档**，和 [`site-review.md`](site-review.md) D1 同一招） | 手上有站点地址；**没有就先去 [`site-review.md` 阶段 0.0](site-review.md#阶段-00--站点地址从哪来先取址再体检)取址** | `node $RANKUP/scripts/seo-audit.mjs --sitemap <sitemap> --json > /tmp/k/audit.json`（**没有 `--out`**，用重定向）<br>`jq -r '.[].overview.title.text // empty' /tmp/k/audit.json \| sort \| uniq -c \| sort -rn \| head -30`<br>`jq -r '.[].headings[]? \| select(.level==1) \| .text' /tmp/k/audit.json \| sort \| uniq -c \| sort -rn \| head -30`<br>再 `node $RANKUP/scripts/seo-audit.mjs --sitemap <sitemap> --density-only`（全站聚合的 1/2/3-gram） | 全站 title/h1 里反复出现的名词短语 + 高频 2/3-gram = 站点**实际在打**的词 | 没有 sitemap 时改逐页：`node $RANKUP/scripts/seo-audit.mjs <url1> <url2> … --json`。全站抓不动 → d |
| **d · 从域名反查**（只有一个域名时） | 手上有域名 | `node $RANKUP/scripts/demand/sitemap-diff.mjs --domain <域名> --all --slug-words --top-words 40`（零配额）<br>`node $RANKUP/scripts/seo-webcafe.mjs mineSeed --input <站点URL>`（**不计配额**）<br>还不够再 `node $RANKUP/scripts/demand/aitdk-lookup.mjs <域名>`（**每域 1 配额**，出「核心搜索词」） | slug 词频里的词族 + 域名画像给的核心搜索词 | 全部空 → 先按 [铁律二](#三条贯穿全部流水线的铁律)开 manifest 分辨「采集失败」还是「站真的没内容」，再 e |
| **e · 转 P1 自造词根** | 什么都没有 | 直接跑 [P1 的第一小时子集](#第一小时最小可执行子集面对-24-个脚本不要发呆先跑这-6-个) 1a–1f，从榜单候选域名里挑 3–5 个同赛道站，再回本表 d 档对它们做 slug 词频 | 从真实需求信号里长出来的词根 | 这一档**不会失败**——1a/1e/1f 几乎不依赖任何前提 |
| **f · 只剩这一档才问** | 上面五档全落空 | 发一句话，**同一条消息里阶段 0 和 e 档已经在跑**，不等回答：「给我一个词根或者一个网址就行；没有的话我按 `<c/d/e 档里最像的那个方向>` 先跑一轮。」 | 一个词根，或者用户默认你的猜测 | 用户不回 → 按你自己反推出的方向跑下去，**不许停在这里等** |

反推出来的词根是「这个站现在在打的词」，不是「应该打的词」。写进 `.rankup/keywords.md` 时标来源 `阶段 0.5-<档>`，
阶段 2d 的竞品差集就是用来揭穿这批词根有多偏的。

**【经验】词根按四类来源列全，再进阶段 2 扩树。** 上面六档回答的是「词根从哪挖」，这一条回答
「挖到的这批词根齐不齐」——四类各列几个，一起进扩树：**产品词**（用户可能直接搜的工具/产品叫法）、
**动作词**（他要完成的那个动作：转换、去除、生成、翻译……）、**场景词**（在什么场合下会用到）、
**用户原话**（社区帖、差评区、问答站里出现过的自然表达，取法见
[`demand-sources.md`](../demand-sources.md) 八）。两条纪律：第一版**不要追求「最准确的那个词」**，
四类各有几个就够开扩树，准不准交给阶段 1 的实勘和阶段 3 的量去判；**场景词留到扩树时再组合**——
一上来就把场景堆进词根，第一版词池会散掉，后面每一层扩的都是噪声。
（独立开发者出海经验分享，外部经验帖，未经本库实测）

#### 阶段 0.6 · 词根说法不确定时先站找词（新兴方向必跑）

**触发**：候选概念是一个刚兴起、连怎么称呼都没有共识的新方向或新能力——调研者手里**有**词根，
但这个词根是自己凭读到的资料（论文、产品发布页、社群讨论）临时拼出来的 1–2 个猜测词，不是这个
赛道里已经确立的说法。这和阶段 0.5「没给词根」是两回事：阶段 0.5 处理"没有词根"，本阶段处理
"词根有，但调研者自己也拿不准这个词对不对"。**不要因为手里已经有一个词就跳过本阶段直接进阶段 1**——
猜测词能不能代表这个赛道，本身就是本阶段要验证的事。

**判据**：拿猜测词直接进阶段 1（亲眼看 SERP）、阶段 2（扩树）会系统性漏词——阶段 2 的下拉联想、
面板相关词，扩的都是"猜测词的近义词"，不会包含调研者自己想不到、但这个赛道里已经存在的站点在真实
使用的措辞。第一步必须是**站找词**：先定位这个赛道里已经存在的相关站点（不管是巨头功能页还是独立
小站/工具站），用面板拉出它们完整的自然搜索关键词组合，作为词池的起点。调研者猜的措辞只用来**定位**
这些站点（搜什么、去哪反查），不能替代真实站点的关键词组合本身。

**怎么做**：

1. 用猜测词 + 相关资讯关键词（技术名词、产品发布新闻标题、社群讨论原话）做零配额定位，找到这个
   赛道里已经存在的 3–8 个站点/产品（巨头功能页与独立小站都算）：`/anysearch` batch_search、
   `/deep-research`、`opencli producthunt/github search` 等。
2. 对定位到的每个站点，跑与阶段 0.5 c/d 档同款的零配额取词：
   `node $RANKUP/scripts/demand/sitemap-diff.mjs --domain <站点> --all --slug-words --top-words 40`、
   `node $RANKUP/scripts/seo-webcafe.mjs mineSeed --input <站点URL>`（不计配额）；
   有面板配额时再补 `similarweb-keywords.mjs --tab relatedKeywords/questions --seed-file <站点词种子>`、
   `semrush-report.mjs --report organic-positions --domain <站点> --db <db>`。
3. 把取到的词并入词池，与猜测词一起作为阶段 2 扩树的起点——**猜测词不再是唯一起点，只是词池的一部分**，
   阶段 2 的三引擎联想、面板相关词都要在这个更大的词池上跑，不是只在猜测词上跑。

**为什么必跑**：站找词能捞出调研者本来就想不到的真实措辞——这才是新兴方向漏词的根因：不是扩树扩得
不够广，是起点本身就窄。跳过这一步，后面扩树扩得再彻底，扩的仍然是调研者自己那 1–2 个猜测词的近义词，
不是这个赛道真实在用的词；决定这个方向该不该做的业务判断（[`selection.md`](selection.md) 的七道闸门，
尤其护城河）如果在这一步之前就下了结论，同样是建立在残缺认知上——见下方「否决前必须反查」。

【实测】单次案例：某新兴方向候选调研中，全程只凭调研者临时拼的 1–2 个候选词直接扩树，未反查该赛道
已存在的站点真实措辞——单案例级别的流程缺口验证，非大规模统计结论，仅作为本阶段存在的依据。

本阶段是[「五个取数动作与编排」](#五个取数动作与编排探索循环)探索广度闸在「词根说法不确定」这个
特例下的具体应用——广度闸把「站→词先行」从这里的特例场景，扩展成了默认路径的必经步骤。

#### 阶段 0.7 · 非英语市场开工卡（目标市场非英语时必填）

**触发**：阶段 0 判定某国的搜索用户以本地语言为主（`hl` 非英语）。**先把这五件事逐条写清楚，
再进阶段 1**——顺序反了，扩出来的词和实际接的页面会对不上：

| # | 写什么 | 要点 |
|---|---|---|
| 1 | 核心词 | 产品帮用户完成的那个动作，不是产品名 |
| 2 | 目标语言 + 国家 | 精确到「语言-地区」（`es-MX`、`es-ES`、`pt-BR`、`pt-PT`、`de-DE`……）；**同语言不同地区的用户不是同一批人，不按语言合并**——延续阶段 0「逐国查，每国一组」的原则，只是把粒度说清楚：语言相同不等于可以共用同一组 `(gl,hl,db)` |
| 3 | 产品卖点 | 页面准备突出的一两个优势 |
| 4 | 目标用户与场景 | 谁在什么情况下用 |
| 5 | 预设页面类型 | 产品页 / 工具页 / 博客页 / 对比页——**阶段 1 拿到 SERP 后必须回头核对这一栏**：首页页面类型和这里预设的不一样，就改页面类型或换词，不能揣着错的预设往下扩树 |

五件事写进调研报告第 1 节，不替代阶段 0 的 `gt.py` 取数命令，只是先把「查什么、给谁查、准备接成
什么页面」定下来——首页全是教程却拿功能介绍页去打，从一开始就没接住意图。
**【经验】（独立开发者出海经验分享，外部经验帖，未经本库实测）**

#### AI / App 组合扩词（阶段 2 默认分支）

每个词根在保留原词的同时，检查两组自然表达：**关键词 + AI** 与 **关键词 + App**。
英文同时试 `AI <关键词>` / `<关键词> AI`、`<关键词> app` / `<关键词> apps`；按实际语序取词，
不为凑数量强拼。例：`AI crochet pattern generator`、`crochet pattern app`、`conduit bending app`。
有原生使用场景时，再从真实联想、竞品词或用户原话补 `for Mac` / `iPhone` / `iPad`；
不是把所有平台后缀做笛卡尔积，也不把 Android 纳入产品交付。

- **先验证表达，再取量**：组合词各走阶段 1 的 SERP 与阶段 2b/2d 的联想、相关词、竞品反查；记录来源为实际发现或模板假设，去重后并入阶段 3 的同一批词池。
- 原词、AI 词、App 词分别保留国家、语种、月量、KD、CPC、来源和采集时间。原词有量不能替代组合词取量；未知不记零，近似变体的量不直接相加当独立市场。
- **意图分别核验**：AI 词可能找生成工具、AI 教程或资讯；App 词可能找下载、商店推荐或特定品牌。不能只因包含 AI 就认定要 AI 功能，也不能把 App 下载需求当网页工具需求。
- App 组合仍做网页 SEO 验证，同时进入[App 市场验证分支](#app-市场验证分支)检查商店需求与竞争；SEO KD 不等于 ASO 竞争度。结合离线、设备能力、使用习惯与市场证据选择客户端形态。
- 组合只是候选生成法，不保证有搜索量或更低竞争；没有新增信号就停止该分支，保留本阶段现有的两层扩树上限。

#### 关键词竞争与竞品页面证据（P2 / P4 共用）

**KD 是复核线索，不是硬闸。** 不同提供方的排名目标、信号、国家与时间窗口不同，分开保留，不平均成新分数；高 KD 不自动否决，低 KD 不自动放行。

- 对关键叶子亲眼记录目标国家、语言、设备与时间下的**前 10–20 条自然结果**：排名、目标 URL、域名、页面类型与任务。广告和其他模块分列；只有部分结果就标实际覆盖，不能冒称完整前 20。
- 优先检查新产品是否已进入前排，但**域名注册不等于产品上线**。分别记录注册、最早可验证产品存档/发布记录、迁移/旧域新内容线索；首快照只证明不晚于该日。无历史数据就留未知，单次排名不叫稳定，注意只看幸存者的偏差。
- 流量尽量落实到**目标 URL 的非品牌自然搜索词与流量**，标国家、窗口、估计来源；只有域级总访问、品牌量或页面排名时，不冒称该工具获得相同自然量。缺目标 URL 数据明确留缺口。
- 结合实际任务验收，记录具体功能/流程缺口与可验证 SEO 缺陷。AITDK 分数既不是 Google 评分，也不是 KD；不能仅靠低分认定容易超越。

**竞品页面报告先离线分流**：已有 `aitdk-opencli.sh` 完整 JSON 时，按 [`seo-box.md`「AITDK 研究报告离线分流」](../seo-box.md#aitdk-研究报告离线分流)生成摘要，AI 默认只读异常 Markdown；仅按证据引用定点回读需要核验的原字段。复用有效采集，不反复读取全部 raw 或重跑面板。机械筛选不覆盖语义承诺与真实功能是否一致，原 SERP 和任务验收仍须保留。

#### 小语种候选词三关与本地竞品取词

**本地竞品页面怎么取词**（非英语市场，零配额优先）：对象是阶段 1 SERP 前排的本地页面，优先「工具
功能 + 内容说明 + 转化入口」三合一页面——它能排到前面，说明需求存在且 Google 认可这种承接方式。
已有该竞品的 AITDK 完整报告时，按上文「竞品页面报告先离线分流」处理，不重复采集；没有就跑
`node $RANKUP/scripts/seo-audit.mjs <url1> <url2> … --density-only`（参数以 `node scripts/seo-audit.mjs --help` 为准）
取本地零配额密度，再人工记 Title、H1、目录、FAQ 的措辞。**不是抄密度**——看四点：页面怎么称呼产品、
哪些相关词与主词共现、强调了哪些本地场景、哪些表达在英文页里不常见。取到的词来源标 `本地竞品`，
并入阶段 2 的词池（见阶段 2「2e」）。

**候选词过三关，未过三关不许写进 `.rankup/keywords.md`**：翻译工具或 AI 产出的候选词一律先标来源
`翻译假设`。

| 关 | 判什么 | 对应哪一步 |
|---|---|---|
| ① 语义确认 | 这个说法在目标语言里自然，不是语法对但没人这么说；判法：这个串有没有出现在目标地区下拉/相关搜索，或本地竞品的 Title/H1 里——两处都没有就按翻译腔处理，能找母语者确认一遍更好 | 本节新增判法，此前流程没有对应步骤 |
| ② 搜索确认 | 放进目标地区搜索框看下拉、相关搜索有没有类似表达，再用工具核量/趋势/难度 | 阶段 2b/2c 下拉联想 + 阶段 3 取量 |
| ③ SERP 确认 | 首页是工具 / 教程 / 测评 / 论坛 / 电商哪一类，决定用什么页面承接 | 阶段 1 页面类型列 + 阶段 6 意图核验 |

**对标竞品在场信号**：候选词进阶段 4「关键词竞争与竞品页面证据」复核时，额外看一眼 SERP 前十或
`semrush-report.mjs --report organic-positions` 里有没有自己平时对标的那批竞品——它们也在为这个词
做页面，**只是方向一致的线索**，量与真实意图仍按阶段 3 取量、阶段 6 意图核验判，不能单凭这一条
就下结论；出现的全是别的行业，回阶段 6 按撞词处理，不要急着定档。

**本土垂直站信号**：前十里出现一个域名权重不占优、却排过知名大站的本土垂直站，是小语种市场没被
大站吃干净、新站可以入场的信号——仍要按现有规则核这个域名的注册年龄与目标 URL 的真实流量，
不能只凭一次排名下结论（与阶段 1 判读的「低 DR 分叉」并列参考）。
**【经验】（独立开发者出海经验分享，外部经验帖，未经本库实测）**

#### 主流水线

| 阶段 | 并行/串行 | 跑什么 | 拿到什么 | 卡住了怎么办 |
|---|---|---|---|---|
| **0 · 档位 + 定国家与语种** | 串行，主线 | [阶段 0](#阶段-0-开工前-30-秒每条流水线都以它开头) 之后紧接着：<br>`python3 $RANKUP/scripts/gt.py region "<词根>" --time 12m --top 15`<br>对每个 over-index 的国家：`python3 $RANKUP/scripts/gt.py compare "<本地语词>" "<英语词>" --geo <国>`<br>把词根翻成该国语种（agent 自己翻，不用脚本） | 一张 `(gl, hl, db)` 三元组清单：**逐国查，每个国家一组**；每国一个「用本地语还是英语搜」的结论；每国一个本地语词根 | **市场是全球，不默认 us。** `--db` / `--gl` / `--hl` 三个参数后面每一步都要带，漏了会默默落到错误市场（`semrush-keyword` 不传 `--db` 落 `jp`）。region 空 → 词太冷或太新，先跑阶段 5 看社区，再定国家。判据 [`trends.md`](../trends.md) W1「印尼用户搜英语 remove background 压过本地语」 |
| **1 · 亲眼看 SERP**（在任何取数之前；**意图核验第一遍**） | **并行 C**，每个（引擎 × 国家）一个 agent | 沙箱浏览器（公开搜索**不需要**登录态），**无痕/隔离窗口 + 显式参数**：<br>Google `?q=<词根>&gl=<gl>&hl=<hl>`<br>Bing `?q=<词根>&mkt=<hl>-<GL>`<br>目标市场本地引擎（Naver / Yandex / 百度 / Seznam），非英语市场必做<br>有钥匙再补计数：`node $RANKUP/scripts/demand/serp-query.mjs "<词根>" --gl <gl> --json`，没钥匙 `node $RANKUP/scripts/seo-webcafe.mjs serp --keyword "<词根>"`（计 1） | 每个引擎的**七样**（[`demand-sources.md`](../demand-sources.md) 一·五）**外加一列「页面类型」**：前十每条是工具页 / 文章 / 商品 / 视频 / 论坛 / 维基 / 新闻 / 官方文档——**这一列就是这个词的真实意图**，阶段 6 要拿它对照 | **DuckDuckGo 不是独立样本**（结果主要来自 Bing 索引）。**不要用二手 SERP 接口代替人眼**：2026-08 起 Google 出站链接换成 `google.com/goto` 跳板，二手通道降级而接口照样 200。盘面里出现 DR 0–3 首页 → 对每个跑 `curl -s https://rdap.verisign.com/com/v1/domain/<域名> \| jq -r '.events[]\|select(.eventAction=="registration").eventDate'` + `aitdk-lookup <域名>`，**`dr:null` 不是 `dr<10`** |
| **2 · 扩树**（最多两层） | **并行 E**（2a–2c 零配额，一条消息三个 agent）→ **串行**（2d 独占面板） | **2a 本地模板**：`node $RANKUP/scripts/demand/word-roots.mjs list --grep <主题>`；`node $RANKUP/scripts/demand/word-roots.mjs expand <词根> --seeds a,b,c --json \| jq -r '.[]."候选串"' > /tmp/k/roots.txt`（**别用 `--out`**：它落 JSON 对象数组，下一步 `--seed-file` 按一行一个读，会把 `[`、`{` 当种子喂进面板，返回空且不报错）<br>**2b 三引擎下拉**：`node $RANKUP/scripts/demand/suggest.mjs "<词根>" --engine google,bing,ddg --hl <hl> --gl <gl> --json --out /tmp/k/suggest-L1.json`；要 26 个方向：`for c in {a..z}; do node $RANKUP/scripts/demand/suggest.mjs "<词根> $c" --hl <hl> --gl <gl> --json --out /tmp/k/soup-$c.json; done`<br>**2c 多语言**：每个国家用阶段 0 翻好的本地语词根把 2b 再跑一遍（`--hl ja --gl jp`）<br>**2d 面板相关词**（一个 agent 顺序跑）：`node $BACKLINK/scripts/similarweb-keywords.mjs --seed-file /tmp/k/roots.txt --tab relatedKeywords --out /tmp/k/sw-kw.jsonl --jsonl`（`--tab` 四选：`phraseMatch` / `relatedKeywords` **量最大** / `trending` / `questions` **专补问句**）；`node $BACKLINK/scripts/semrush-report.mjs --report keyword-magic --keyword "<词根>" --db <db>`；反查 3–5 个同赛道、站龄 9–24 个月的站 `node $BACKLINK/scripts/semrush-report.mjs --report organic-positions --domain <竞品> --db <db> --out /tmp/k/pos-<竞品>.json` 做差集<br>**2e 本地竞品页面取词**（非英语市场必做，零配额）：对阶段 1 SERP 前排的本地页面（优先三合一页面）取词，法子与判据见[「小语种候选词三关与本地竞品取词」](#小语种候选词三关与本地竞品取词)<br>**第二层**：把第一层里过了阶段 4 筛子的叶子当新词根，再走一遍 2b + 2d（**只扩两层，到此为止**） | 一棵树：根 → L1 叶子（模板串 + 三引擎联想 + 面板相关词 + 竞品差集 + 本地竞品词） → L2 叶子。三引擎的差集本身是信息（实测 Bing 独有 "not working"/"hotkey" 类问题串，Google 独有平台串） | **扩出来的是候选串，不是关键词**——没有量也没有难度。「我扩出了 300 个词」≠「找到 300 个词」。**停止条件**：某叶子在完成取量与必要反查后，需求或实际竞争证据不足以继续，**可停止该分支并记录依据；不能仅因 KD 高就停止**；整棵树最多两层。`suggest.mjs` 某引擎 `null` = 没取到（开 manifest），`[]` 才是真没联想。不知道竞品是谁：① `similarweb-query --report similar-sites`；② 阶段 1 前十里专门为该词做的独立站；③ `site-network.mjs --domain <已知竞品>` 拿兄弟站。**2d 的竞品排名词反查就是[「五个取数动作与编排」](#五个取数动作与编排探索循环)里的站→词，「不知道竞品是谁」这三条就是站→站**——扩树扩不动、或扩出来的全是种子变体时，去跑这两个动作，不要在同一个词根上死磕 |
| **3 · 取量 / KD / CPC** | **串行 · 独占面板**（铁律三），一个 agent 按国家逐库跑 | 初筛整棵树：`node $BACKLINK/scripts/semrush-keyword.mjs --kw-file /tmp/k/tree.txt --bulk --db <db> --out /tmp/k/kw-<db>.jsonl`（每个国家一次，100 词/次）<br>过筛叶子回单词模式：`node $BACKLINK/scripts/semrush-keyword.mjs --kw "<词>" --db <db> --out /tmp/k/kw-single.jsonl`（补 `globalVolume` / `byCountry`）<br>入选叶子逐个：`node $RANKUP/scripts/seo-webcafe.mjs kd --keyword "<词>" --gl <gl>`（每词 1，7 天缓存）<br><br>**⚠️ 量级交叉验证（单词，决定生死时必做）：** `node $RANKUP/scripts/gefei-ask.mjs --session <描述性名> --slice <本轮名> --question "查一下 <词> 美国的月搜索量，以及全球搜索量"`（走 OpenCLI 驱动已登录 Chrome 问哥飞 SEO Agent，Google Ads 级精度；本机未配置 `SEO_WEBCAFE_COOKIE`，不用 `seo-webcafe.mjs chat`，见 [`seo-webcafe.md`](../seo-webcafe.md)「SEO Agent 可以查关键词搜索量」）<br>**Trends 锚点交叉验证（硬规则，出结论前必做，不是可选步骤）**：先单独拉一次锚点（默认 `gpts`）过去 12 个月的曲线取全年均值做本轮校准基准；再把入选叶子和锚点（量级差超过约 10 倍换同量级第二锚点）同框 `python3 $RANKUP/scripts/gt.py compare "<词>" "<锚点>" --geo <国> --time 12m`，用锚点的 Semrush 实测月量与它自己的 12 个月均值算出「1 指数点 ≈ N 次/月」，折算候选词的月量区间，和 Semrush 报的月量算偏差倍数——判据与折算表见 [`trends.md`](../trends.md)「〇·六」<br>本地折算：`node $RANKUP/scripts/demand/keyword-value.mjs --in /tmp/k/kw-<db>.jsonl --json` | 每片叶子的月量、`globalVolume`、KD、CPC、竞争密度、意图标签；**每片叶子的 Trends 折算月量区间与相对 Semrush 的偏差倍数，或标「Trends 无法分辨」**；top 9 盘面与 `linkBudget`；每个词的 CPC 与同批中位数之比 | **bulk 模式没有 `globalVolume` 也没有 `byCountry`**（恒为 null，不是查不到）。`--db` 别省。主指标不可用记 `volume:null + noData:true`，页面明确显示零才记 `volume:0`；`kd` 摘要行印「月搜 —」是**停止信号**不是「按 KD 走」。`cpc:null ≠ cpc:0`。**只有零需要被证明是零**：决定生死的零换一种调用复查到两次一致。**SEO Agent 搜索量核实的数据与 Google Ads Keyword Planner 完全一致**（2026-09-04 实测），Semrush 与 `kd` 的量级存疑时用它做仲裁。**Trends 折算偏差超过 0.5x–2x 区间、且换锚点复测方向一致时，按折算区间重新定档，不采信 Semrush 原值**（见 [`trends.md`](../trends.md)「〇·六」的判读用词） |
| **4 · 筛子** | 串行，主线判读，**不跑脚本** | 对阶段 3 的表逐行套两条（**本 playbook 裁定，来自用户硬规则**）：<br>① **月量太低且 CPC 低 → 直接否**：默认阈值 **月量 < 500 且 CPC 低于同批中位数**；做「精品工具页 + 关键词域名」时按 [`demand-discovery.md`](../experiences/demand-discovery.md) 二·规模化心得 2 放到「几千到一万出头就值得上」，做大站另换一套——**阈值写进报告第一节，改了要写为什么**<br>② **竞争复核**：KD 仅用于安排复核顺序；按上文「关键词竞争与竞品页面证据」检查前 10–20 结果、新产品上线证据、目标 URL 非品牌自然量及具体任务/SEO 缺陷，分别给出支持、反证和未知，不能仅按 KD 分档淘汰 | 存活叶子清单 + 每片叶子的档位；**存活叶子决定第二层扩不扩** | 全部叶子被筛掉 → 不是「这棵树死了」，先看阶段 3 的 manifest 与 `noData` 比例；面板 0 量的词**必须**经阶段 5 再判（28 天盲区）。导航类意图（品牌词）直接去掉——导航词抢不走 |
| **5 · 社区验证（必做，不许跳）** | **并行 G**（零配额，与阶段 3 同时开） | **先问一句要不要借浏览器**：Reddit / X / 小红书的采集后端是 OpenCLI，会在用户的 Chrome 里开标签页；用户没点头就只跑 HN、下拉、YouTube、B 站、V2EX、GitHub 与 Jina 读公开页这些纯 HTTP 通道，报告里写明跳过了哪个平台（判据 [`discipline.md`](../discipline.md) 五·5）。<br>**派 sub agent 跑这一步时，把本行「跑什么」整块原样贴进它的 prompt，并要求它产出四平台各一行状态**（2026-09-02 实盘：主线只写了「community demand signals」，子代理自己发挥，只跑了 Reddit 和 HN，X / YouTube / B 站一条没跑，报告里也没人发现）。<br>**Reddit 两个窗口对照**（脚本内部走 `opencli reddit search --site-session persistent`：整批复用一个 reddit.com 标签页，不再每次调用新开标签页导航首页；用户看到「一直刷新首页、从没搜索」是 v1.8.7-custom.3 及更早的行为；yan.4 起 `reddit search` 直接导航到这次查询的搜索结果页，标签页 URL 就是查询本身，搜索仍是页内 fetch）：<br>`node $RANKUP/scripts/demand/reddit-wishes.mjs --topic "<词根>" --time week --limit 40 --json --out /tmp/k/reddit-week.json`<br>`node $RANKUP/scripts/demand/reddit-wishes.mjs --topic "<词根>" --time month --limit 100 --json --out /tmp/k/reddit-month.json`<br>`node $RANKUP/scripts/demand/hn-signals.mjs --mode ask --q "<词根>" --days 14 --json`<br>**X / YouTube / B 站 / 小红书**走 `/agent-reach` 的命令组（下面四条 2026-09-03 在本机实跑通过；先 `agent-reach doctor --json` 看每个平台的 `active_backend`，doctor 说的优先）：<br>X：`opencli twitter search "<词根>" --limit 50 -f yaml --site-session persistent`（doctor 报 OpenCLI 后端时；`twitter search` 需要 twitter-cli 配好 cookie，没配会报 `not_authenticated`）<br>Reddit 补位（`reddit-wishes` 只抓许愿句式）：`opencli reddit search "<词根>" --limit 50 -f yaml --site-session persistent`<br>YouTube：`yt-dlp --dateafter now-14days --no-download --print "%(upload_date)s | %(title)s | %(view_count)s | %(webpage_url)s" "ytsearch30:<词根>"`（**不要加 `--flat-playlist`**，flat 模式拿不到 upload_date 全是 NA；`ytsearchdate` 前缀本版 yt-dlp 不支持；30 条要 1–2 分钟，空输出 = 前 30 条相关结果里没有 14 天内的，不是命令坏了）<br>B 站：`bili search "<词根>" --type video -n 50`（无需登录；B 站不要用 yt-dlp）<br>小红书 / V2EX：`opencli xiaohongshu search "<词根>" -f yaml`、`curl -s https://www.v2ex.com/api/topics/hot.json`<br>**搜索侧的短时信号**：`python3 $RANKUP/scripts/gt.py compare "<词根>" --time 1d`（24 小时、8 分钟一点）与 `--time 7d --raw`（7 天小时级），必要时 `related "<词根>" --time 1d` 看同期 rising 词；**新词单独查**，与大词同框会被归一化压成 0（2026-09-03 实跑：openclaw 与 chatgpt 同框全程 0，单独查 60 上下）。<br>没有登录态又不想开浏览器时，`/tuner` 的 social 端点是 API 替代；泛网页讨论用 `/anysearch` 的 `batch_search`；`/deep-research` 只做背景不出条数。按词根（含本地语词根）搜近 14 天的帖子/视频，逐条记 `平台 \| 日期 \| 标题 \| 互动数 \| 链接`，再取近 30 天做基线 | **四平台各一行**（Reddit / X / YouTube / B 站；做中文市场再加小红书）：`平台 \| 状态(ok/failed/skipped+原因) \| 近 14 天条数 / 日均 \| 前 30 天条数 / 日均`；以及最高互动的 3 条原话。**缺一行就是没做完**，不许只交 Reddit | **口径**：近 14 天有帖 **且** 14 天日均明显高于 30 天日均（≥2 倍）→ **新起话题**，面板 0 量不构成否决；14 天有帖但与 30 天持平 → 存量需求，以面板量为准；14 天无帖 → 先开 manifest（Reddit RSS 429 是常态），全 `ok` 才记「社区无讨论」。`/agent-reach` **只取原话不出数字**——条数由你数，写进报告时带链接。**只跑面板不跑这一步的报告不许下结论** |
| **6 · 意图核验**（与 [`lifecycle.md`](../lifecycle.md) 段 1 · 1.2 同名，独立成行） | 串行，主线判读，**不跑脚本** | 把三样东西并排：阶段 1 的**页面类型列**、阶段 5 的**原话**、阶段 3 的**意图标签**。问一句：**用户搜这个词时到底要什么？和我以为的一样吗？** | 一行结论：`意图核验：<词> 真实意图=<X>（SERP 前十 <n> 条是<页面类型>），我原以为=<Y>，一致/撞词` | **撞词案例（用户原话）**：以为「宠物诊断」是「测你内心是哪种动物」的娱乐测试，SERP 前十全是**给宠物看病**的兽医内容——两个意思共用一个串，面板月量全归了兽医意图，娱乐那个意思的真实搜索量极低。撞词时**把两个意思拆开各自估量**：拿阶段 2 的联想串看哪个意思占多数、拿阶段 5 的原话看社区在聊哪个；估不出就写「撞词，娱乐意图量未验证」，不许把总量当自己那个意思的量。医院案例见 lifecycle 6.2：量对、意图错，页面白建 |
| **7 · 折成钱**（不能跳过） | **串行 · 独占面板**（与阶段 3 同一个 agent 顺序跑）+ 本地 | ① 同类站真实流量：`node $BACKLINK/scripts/similarweb-query.mjs --domain <竞品> --report performance`；`node $BACKLINK/scripts/semrush-report.mjs --report organic-positions --domain <竞品> --db <db>`<br>② 本地折算（零配额）：`node $RANKUP/scripts/seo-webcafe.mjs money --income <目标$> --kws <存活叶子数> --kd <中位KD>`；`node $RANKUP/scripts/seo-webcafe.mjs kgr --volume <月搜> --intitle <allintitle 数> --kd <KD>`；`node $RANKUP/scripts/demand/keyword-value.mjs --in /tmp/k/kw-<db>.jsonl --json`（扩树后再算一次加权 CPC） | 同类站面板真实流量 → 收入区间；达到目标收入要的 UV / 日搜索量 / 外链投入 / ROI；KGR / EKGR / KDROI；扩树前后两个加权 CPC | 面板 `noDataTextObserved:true` 是观测事实（页面渲染出「没有此网站的数据」且连读三次一致），不是「流量小」。**扩完树加权 CPC 掉下来时，「盘子更大了」是假好消息**。CPC 是 U 型不是越高越好，参照系是这批词自己的中位数 |
| **7' · 趋势形状**（与 7 并行，不同工具） | 并行 | `python3 $RANKUP/scripts/gt.py compare "<词根>" "<参照词>" --geo <国> --time 5y`；`python3 $RANKUP/scripts/gt.py related "<词根>" --geo <国>` | 季节尖峰 / 长期衰退 / rising 飙升词（回填到树里） | 全组连坐，见 P1 阶段 6 |
| **8 · 收敛** | 串行，主线 | `/keyword-research` **只用第 4 相（意图分类）和第 7 相（聚簇）**，喂给它阶段 3 实测的量/KD/CPC | 意图标签 + pillar/cluster 骨架 | **严禁跑它的第 5 相 Score**：那个 skill 没有数据源，difficulty 与 volume 是编的。rankup 出数字，它只出分类骨架 |

### 判读

| 阶段 | 判据在 |
|---|---|
| 0 国家与语种 | [`trends.md`](../trends.md) W1 全部五步；[`demand-sources.md`](../demand-sources.md) 九·五「词根库全是英文，这是整个社群共同的盲区」 |
| 1 页面类型与盘面 | [`demand-sources.md`](../demand-sources.md) 一·五「SERP 盘面怎么读」：domainMatch 是启发式；精确域名命中多 → 成熟小生态，难度分往往低估；首页多 → 新站难插入，内页多 → 有缝。四类直接否的形状（[`demand-discovery.md`](../experiences/demand-discovery.md) 二·SOP 第 6 步）：搜索目标不可替代 / 引擎自己出答案 / 季节尖峰 / 对抗性工具。**首页全是新闻影视赛事成人 → 需求真实但不是工具需求，否**。低 DR 分叉：②·五「<6 个月低流量什么都不说明；9–18 个月高流量最强信号」 |
| 2 扩树 | [`demand-sources.md`](../demand-sources.md) 九·五「候选串 ≠ 关键词」；九·六「漏掉的三类构词」（泛型入口词 / 问句 / 拼写变体）与 4 条操作规则；九·七「跨平台自动补全」（Amazon 有而 Google 没有的常是高购买意图词）；九·六末「品牌截流词 KD 通常很低」 |
| 3 量 | [`demand-sources.md`](../demand-sources.md) ②·六·四（模型流量何时高估）；[`seo-webcafe.md`](../seo-webcafe.md)「月搜量必须配捕获率一起看」「零必须复查」；**Trends 锚点交叉验证怎么选锚、怎么折算、什么情况下降权 Semrush 数字**见 [`trends.md`](../trends.md)「〇·六」 |
| 4 筛子 | 本 playbook 阶段 4 与「关键词竞争与竞品页面证据」为当前裁定，KD 不作硬闸；以下历史经验中的 KD/站龄阈值只作线索：[`experiences/webcafe-topics.md`](../experiences/webcafe-topics.md) 一~二「低 KD 不等于能做；词龄 >30 天且竞品域名 >20 天要考虑放弃」；[`demand-discovery.md`](../experiences/demand-discovery.md) 二·SOP 第 3 步「排除 NSFW；KD<30；导航类去掉」 |
| 5 社区验证 | 本 playbook 阶段 5 那条口径（14 天 vs 30 天日均）；[`demand-sources.md`](../demand-sources.md) 八「用户的原话」+ 28 天盲区那段；[`demand-discovery.md`](../experiences/demand-discovery.md) 四·3 许愿句式 |
| 6 意图核验 | [`lifecycle.md`](../lifecycle.md) 段 1 · 1.2「必须独立于搜索量做」；本 playbook 的宠物诊断撞词案例 |
| 7 钱 | [`demand-sources.md`](../demand-sources.md) 十·五 + [`demand-discovery.md`](../experiences/demand-discovery.md) 八·第六条：全绿指标下同类站真实流量几百–八千/月 = **$20–100/月**；搜索量→流量→收入两次折损各一个数量级。CPC 的 U 型：八「CPC 怎么读」。本地数值：[`seo-webcafe.md`](../seo-webcafe.md)「本地命令数值判读指引」 |
| 7' 趋势 | [`trends.md`](../trends.md) 〇「必须双锚」+ 〇·五「全组连坐」 |

### 省配额

一个词根跑完全套 = **seo.web.cafe 约 (存活叶子数 + 1) 次**（每叶 `kd` 1 + `serp` 1，若无 serper）+ **面板约 4–8 次**（每国 bulk 1 + 单词补跑 + 每竞品 1–2）。

| 档位 | 谁 |
|---|---|
| **零配额，放开跑** | 阶段 1 人眼实勘 · 2a `word-roots` · 2b/2c `suggest.mjs`（纯 HTTP，三引擎，不需要钥匙）· 5 `reddit-wishes` / `hn-signals` / `/agent-reach` · 7 `money` / `kgr` / `keyword-value` · 7' `gt.py` |
| **吃 seo.web.cafe 共享池** | 1 `serp`（每次 1）· 3 `kd`（每词 1，7 天缓存内免费，别为「刷新一下」加 `--force`） |
| **面板，一次一个采集器** | 2d `similarweb-keywords`（每个种子一次页面加载，`--settle` 默认 18 秒）· `semrush-report keyword-magic / organic-positions` · 3 `semrush-keyword`（bulk 100 词/次）· 7 `similarweb-query` |
| **省配额的关键动作** | **初筛用 bulk，入选才回单词模式**；**一次装一堆**：同一个面板窗口连续跑完所有国家库与所有竞品再关；阶段 1 人眼实勘完全不花配额而它最重要——省配额时砍二手 SERP，不砍实勘，**更不砍阶段 5** |

### 与全局 `/keyword-research` 的分工（写死，别每次重想）

| 谁 | 出什么 | 不许出什么 |
|---|---|---|
| **rankup（本 playbook）** | 所有**数字**：量、KD、CPC、盘面计数、竞品词库、加权 CPC、社区讨论条数 | — |
| **`/keyword-research`** | 意图分类骨架（第 4 相）、pillar/cluster 模板（第 7 相）、交付格式 | **任何量/难度/机会分**。它没有数据源，第 5 相 Score 的两个输入都是它自己编的 |

### 收尾

写 `.rankup/research/<词根>-<YYYY-MM-DD>.md`，八节固定，每节一张表或几行，**没跑的节写「未验证」不许留空**：

```
# <词根> 调研（YYYY-MM-DD）
## 1 国家与语种        (gl,hl,db) 清单 · 每国用本地语还是英语 · 筛子阈值及理由 · 非英语市场附阶段 0.7 开工卡五件事，locale 精确到语言-地区
## 2 SERP 页面类型      每引擎×每国前十的页面类型构成 + 七样 · 非英语市场另记本地竞品页（三合一优先）
## 3 扩树              根 → L1 → L2；每片叶子标来源（模板/google/bing/ddg/面板/竞品差集/本地竞品/翻译假设）与层级；停在哪一层、为什么 · 探索日志（动作/输入/新增词根数/新增站数/触发器/备注）+ 非种子词根清单
## 4 量·KD·CPC         每叶一行，带口径(db/gl/日期)；bulk 与单词模式分开标
## 5 筛子结果           存活叶子 / 淘汰叶子 + 淘汰依据（哪条阈值）
## 6 社区验证           每平台：近 14 天条数·日均 / 前 30 天条数·日均 / 结论(新起/存量/无) / 3 条原话带链接
## 7 意图核验           真实意图 vs 我以为的；撞词则两个意思各自的量估计
## 8 折成钱             同类站面板真实流量(口径+日期) → $区间；money/kgr 输出；扩树前后加权 CPC
裁决：能排上去 <是/否/未验证，依据> ；排上去能赚 <$区间/未验证> ；下一步 <立项/否决/补哪一步>
```

再同步三处：`.rankup/keywords.md` 逐叶一行（带层级与口径；来源枚举与第 3 节一致，含 `本地竞品`/`翻译假设`）；`.rankup/decisions.md` 一行裁决；
`.rankup/checks.md` 打勾 [`research-checklist.md`](../research-checklist.md) 必做项（含 1.5 意图核验、3.7/3.8 社区验证）与第七节。

---

## P4 · 竞品调研 / 反查谁在赚钱

### 触发

「谁在赚钱」「反查这个站」「他还做了哪些站」「帖子说月入 X 是真的吗」「竞品调研」
「他排了哪些词」「这站流量哪来的」「竞品最近在做什么」

### 产出

1. `.rankup/decisions.md` —— 一份**跨源对照表**：每个数字带来源面板 + 报告页 + as-of 日期 + 口径（全球/国家库、总访问/自然流量），**并排列出，不做算术运算**
2. 一句明确的 verdict（证实 / 部分证实 / 无法证实 / 反证）**由你下**，附判据出处
3. 站群清单（如果有）+ 每个兄弟站「做成了 / 做了没跑起来」的分类——**后者才是机会**

### 页面竞争补充

需要判断竞品哪里可改时，复用 P2「关键词竞争与竞品页面证据」：取入选目标页的 AITDK 完整报告，再按 `seo-box.md` 的离线分流命令读取异常摘要。它补充产品/SEO 缺口，不能替代本节收入、渠道、目标页面自然量的核验，也不把正常项展开推送。

### 流水线

本节的站→词、站→站两个动作就是[「五个取数动作与编排」](#五个取数动作与编排探索循环)编排③（有域名）
的具体展开；反查出的头部词交 P2 后按编排①继续。

| 阶段 | 并行/串行 | 跑什么 | 拿到什么 | 卡住了怎么办 |
|---|---|---|---|---|
| 0 | 串行 | [阶段 0](#阶段-0-开工前-30-秒每条流水线都以它开头) | 档位与钥匙 | — |
| **1 · 钱的信号** | **并行 F**（全部零配额或不计配额） | `node $RANKUP/scripts/demand/stripe-referring.mjs site --domain <域名>`<br>`node $RANKUP/scripts/seo-webcafe.mjs referringSite --domain <域名>`（**不计配额**）<br>`node $RANKUP/scripts/demand/boards.mjs trustmrr --board mrr --limit 60 --json` | 该域名在 Stripe 引荐榜的**在榜轨迹**（31 个月历史）；TrustMRR 上有没有它 | 不在 Stripe 榜 ≠ 没收钱——可能用长尾网关，去阶段 1' |
| **1' · 长尾网关**（Stripe 榜没有它时） | 并行 F | `node $RANKUP/scripts/demand/payment-referrers.mjs list`<br>`node $RANKUP/scripts/demand/payment-referrers.mjs serp <网关> --max-queries 2` | Creem / Lemon Squeezy / Paddle / Gumroad 等网关的引荐站 | `serp` 走 seo.web.cafe，**每查询 1 次配额**，`--max-queries` 默认 2 就是为了省。逐 query 记状态进 manifest，**查询失败 ≠ 没人引用** |
| **2 · 域名画像** | 并行 F | `node $RANKUP/scripts/demand/aitdk-lookup.mjs <域名>` | 注册日期 / 站龄 / 月访问 / 流量结构 / DR / 环比 / 核心搜索词 | `✗ HTTP 429/403` = 被挡，不是没数据 |
| **3 · 站群反查** | 并行 F | `node $RANKUP/scripts/demand/site-network.mjs --domain <域名> --confirm --max 25 --json --out net.json` | 同一主体运营的其它站 + 共同指纹 + 回访状态 | 脚本**只记事实不裁定强弱**。`revisit=fetch_failed` = 这次没看到，不是不共享指纹。**「无共同指纹」是站群的常态**（各站独立 GA4 / 埋点进 GTM 容器 / 服务端埋点），空结果读成「这条路没找到」 |
| **4 · 广告与供给侧** | 并行 F | `node $RANKUP/scripts/demand/ads-transparency.mjs creatives --domain <域名> --region US`<br>`node $RANKUP/scripts/demand/sitemap-diff.mjs --domain <域名> --all --slug-words --top-words 40` | 他在不在持续买流量（持续投放 = ROI > 1）；他用几页吃了多少词 | ads-transparency 不需要 token 不需要登录。**广告数值不准，趋势与量级对**（50K 真值 40K–60K），**不进任何财务测算** |
| **5 · 面板真实流量** | **串行 · 独占面板**（铁律三） | 一个 agent，一个会话，顺序跑完：<br>`node $BACKLINK/scripts/similarweb-query.mjs --domain <d> --report performance`<br>`--report channels` / `--report similar-sites` / `--report audience-geo` / `--report site-keywords`<br>**`node $BACKLINK/scripts/semrush-traffic.mjs --domain <d>`** ← 这一条是口径对齐的关键<br>`node $BACKLINK/scripts/semrush-overview.mjs --domain <d> --db <目标国>`<br>`node $BACKLINK/scripts/semrush-report.mjs --report organic-positions --domain <d> --db <目标国>`<br>`--report organic-pages` / `--report backlinks-overview` | 总访问 + 渠道构成（`channels` 报表里的搜索流量占比——判断该站是否靠自然搜索获客） + 相似站 + 地理分布 + 站点词 / **Semrush 侧的总访问量口径（.Trends）** / 单国家库自然流量 + 排名词 + 主要页面 + 反链 | **两家「差三倍」多半是拿错了数**：`semrush-overview` 给的是**自然搜索**估算，Similarweb 给的是**总访问**，本来就不同量级。要并排就用 `semrush-traffic.mjs` 的 .Trends 总访问——2026-08-28 实测某大站两家差 2.4%。（该脚本 `--window` 默认 **foreground**，全仓唯一例外：这张报表在后台标签页里不水合。）<br>**只有 performance 报表有结构化 metrics**——在渠道页上跑 deriveMetrics 会把筛选器文字当数值抓（实测 globalRank 抓成 1）。<br>`organic-pages` 从 URL 后方读当前行（旧版向前读会整体错位）。<br>**一次装一堆**：同一个面板窗口跑完所有域名再 close。**批量对 6–10 个同类站跑这套 `channels`（搜索占比）+ `organic-positions`（排位词）组合，就是 P2 阶段 4 否决前必须完成的站找词 + 词找站反查（见前文「否决前必须反查」）** |
| **6 · 薄编排复核**（帖子声称数字时） | 串行，在 5 之后 | `node $RANKUP/scripts/demand/revenue-site-audit.mjs --domain <域名> --source-url <帖子链接> --claimed-visits <n> --claimed-organic-share <pct> --claimed-mrr <n> --keyword <主词> --db <目标国> --out audit.json` | 各源原始对照数据 + 倍差事实，**不含 verdict** | 它顺序调用现有 AITDK / Similarweb 两张报表 / Semrush / sitemap / KD 脚本。`--from <目录>` 可离线重整已保存的原始文件（**不重跑不再花配额**）。原始文件全保留在输出的 `rawFilesDir` |
| **7 · 定性背景**（可选，判断「他为什么能起来」） | 并行，与 5/6 无冲突 | `/deep-research` 或 `/agent-reach`：查这个品牌/产品在 Reddit / X / 小红书 / 播客里的讨论<br>`node $RANKUP/scripts/webcafe-forum.mjs chat-search "<品牌或赛道>"` | 叙事与打法（社群里有没有人拆过它） | **这一步只出定性叙事，不出任何数字**。哥飞社区那条**优先于问 AI**：`chat-search` 拿的是群聊归档原文，不经模型转述、零 AI 额度。**匿名不报错，只把正文抹成空串** |
| 8 | 串行 | 他排的头部词当**词根**进 [P2](#p2--词根调研这个词能不能做扩成树)，看这棵树自己能不能进 | 立项 / 否决 | — |

### 判读

| 阶段 | 判据在 |
|---|---|
| 1 收入源 | [`demand-sources.md`](../demand-sources.md) 二「收入数字该信谁」：TrustMRR = Stripe 实连（可当数字）；traffic.cv = 定性；Toolify 只说明「在收钱」。派生指标 `到达付费页比例 = Stripe 引荐 ÷ 总访问`（实测算例 ≈8.60%），**榜上的是优等生，保守按 1% 折算** |
| 3 站群 | [`demand-sources.md`](../demand-sources.md) 九·二 strong/medium/weak 指纹表：GA4/AdSense/Clarity/Umami 账号 ID 相同 = strong；同一 `utm_source` 或共享 GTM 容器 = medium；**只有一条外链 = weak，不构成证据** |
| 4 广告 | [`demand-discovery.md`](../experiences/demand-discovery.md) 一·3：口径警告——数值不准，趋势与量级对，不进财务测算 |
| 5 两家打架 | [`demand-sources.md`](../demand-sources.md) **②·六·四** + **②·六**：**Similarweb 默认全球，Semrush 只给一个国家库**。并排之前先看目标国占比（实测美国占比 21–39%，光这一条就是约 5 倍）。判断渠道构成用 Similarweb 自己的 channel mix，**不要跨面板相减**。差 >2 倍必须归因（地理？渠道口径？模型失真？） |
| 5 页数规划 | [`demand-sources.md`](../demand-sources.md) **②·七**：别按「词数」规划页数——查竞品 sitemap，看它**用几页吃了多少词** |
| 6 verdict | [`demand-sources.md`](../demand-sources.md) 第十节那四条：`estimateRatio > 2` → 两源打架，claimed「无法证实」，**不许引用较高的那个数**；`similarwebPerformanceVsChannelsRatio > 1.35` → 同一面板两张报表自相矛盾，两个原始字段都保留；自然占比 claimed 与面板差 ≤5pp 吻合 / ≤20 部分吻合 / 更大是反证；MRR 只在 `stripeVerifiedForThisDomain:true` 且 `claimedToVerifiedRatio ≤1.1` 才算证实——**Stripe 只证收入规模，不证「靠哪类页面/渠道赚的」** |
| 自有计数器 | [`demand-discovery.md`](../experiences/demand-discovery.md) 一·7：引用竞品页面上任何「实时数字」之前**先 `curl -sI` 看 `age` / `x-*-cache` / `cache-control`**——实测某站 Live Stats 三次不变，`age: 521292`（6 天前的缓存） |
| 站群里哪个是机会 | [`demand-sources.md`](../demand-sources.md) 九·二末：价值在「哪几个赛道做成了、哪几个做了没跑起来」，**后者才是机会** |

### 省配额

| 档位 | 谁 |
|---|---|
| **不计配额**（seo.web.cafe 明确不扣） | `referring` / `referringMonth` / `referringSite` · `translatePage` · `translateAggregate` · `mineReport` |
| **零配额** | `stripe-referring` · `ads-transparency` · `site-network` · `sitemap-diff` · `boards`（浏览器但不计额度） |
| **吃 seo.web.cafe 共享池** | `aitdk-lookup`（每域 1）· `payment-referrers serp`（每查询 1） |
| **面板配额** | 阶段 5 全部。**一个域名跑全 5 张 Similarweb 报表 + 4 张 Semrush 报表 = 9 次页面加载**，规模在阶段 0 定死 |
| **免费重跑的技巧** | `revenue-site-audit --from <已保存目录>` 离线重整，不重新取数 |
| **不要用** | `stripe-referring top --enrich` 的批量补总访问量（**吃配额**）——改用 `--visits <本地 JSON 映射>` |

### 收尾

- 跨源对照表 → `.rankup/decisions.md`。**每个数字四件套：来源面板 + 报告页 + as-of 日期 + 口径**；
  两源并排列出，**不做算术运算**，渠道行合计不得冒充 Performance 总访问
- 站群清单 → `.rankup/decisions.md`，逐个标「做成了 / 没跑起来」
- 原始采集文件留在 `rawFilesDir`（默认 `.rankup/evidence/demand/revenue-site-audit-<时间戳>/`），**不要清理**
- 非英语市场里查到的本地竞品（尤其三合一页面）→ 项目侧 `.rankup/competitors.md`（可选文件，模板见 [`project-memory.md`](../project-memory.md)）；文件不存在就照模板新建，不重新调研已收录过的竞品
- `.rankup/checks.md` 打勾 research-checklist 第四、五、六节

---

## 附 · 兄弟 Skill 在这条链路里的位置

全局装了一批 Skill，其中只有四个该进调研链路。**写死在这里，不要每次重新评估。**

| Skill | 进不进 | 在哪一步用 | 硬约束 |
|---|---|---|---|
| **`/anysearch`** | **进** | P1 阶段 1f | 覆盖 capability-map「手工源」表里 turbo0 / IndieHackers / HuggingFace Trending / Arena.ai / StackOverflow / AppSumo / AlternativeTo 那几行——**它们没有脚本，此前只能靠人**。`batch_search` 一次并行多条；`extract` 取整页正文。**匿名可跑（已实测）**，零 rankup 配额 |
| **`/agent-reach`** | **进** | **P2 阶段 5（社区验证，必做）**、P1 阶段 1 补位、P4 阶段 7 | 覆盖 X / YouTube / B 站 / TikTok / V2EX / 小红书——rankup 只有 `reddit-wishes` 一个社区脚本，其余平台一个都没有。**只取原话，不出数字**；近 14 天条数由你数、带链接 |
| **`/keyword-research`** | **半进** | P2 阶段 8，**只用第 4 相和第 7 相** | 它**没有任何数据源**（`Data Sources` 那节写明"Without tools, ask for seed keywords"）。它的第 5 相 Score 会凭空生成 volume 和 difficulty 1-100——那与 rankup「脚本只采集、数字必须有出处」的全部纪律直接冲突。**严禁跑它的 Score 相** |
| **`/deep-research`** | **半进** | P4 阶段 7、P1 用户提到陌生领域时 | 它是 WebSearch 的多角度方法论。**只用于赛道背景的定性理解**，产出不许进 `.rankup/keywords.md` 或任何带数字的表 |
| **`/opencli`** | **底座** | 所有需要真浏览器的阶段 | 会话纪律、`--window background` 默认、`close` 必须显式——`discipline.md`「浏览器与取数」一节已指向它，本文件不重复 |
| **`/backlink`** | **底座** | P2 阶段 2d/3/7、P4 阶段 5 | Semrush / Similarweb / Tools Share 脚本的宿主。未装：`npx skills add example-owner/yan-skills --skill backlink -g -y` |
| `/ai-seo`、`/seo-geo`、`/seo-audit` | **不进** | — | 它们是**优化侧**（决定做了之后怎么做好），在调研阶段没有输入可给。立项之后才登场 |

---

## 维护契约

新增一个调研脚本或手工源时，**同时改四处**（少改一处，那条能力就只存在于那次对话里）：

1. [`capability-map.md`](../capability-map.md) —— 底账加一行
2. [`demand-sources.md`](../demand-sources.md) —— 源 → 脚本路由表加一行
3. [`research-checklist.md`](../research-checklist.md) —— 验收矩阵加一个勾选项
4. **本文件** —— 塞进 P1 / P2 / P4 中它真正该出现的那个阶段，标明并行/串行与配额档位

**只加进底账不加进本文件 = AI 知道有这个能力，但不知道什么时候跑它。**
