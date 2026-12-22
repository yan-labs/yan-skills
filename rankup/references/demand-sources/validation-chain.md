# 需求数据源 · 候选验证链路

> 来自 [`demand-sources.md`](../demand-sources.md) 第十、十·五节。

## 十、候选验证链路

前九节只产候选；验证顺序与两路裁决只见 [`entry.md`](../playbooks/entry.md)。

| 从来源拿到什么 | 移交入口 / 唯一源 |
|---|---|
| 候选域名、主词、市场、来源与采集状态 | [`entry.md` 入口卡](../playbooks/entry.md#2--产出) |
| GT 趋势与量、原始读数 | [`trends.md` gpts 基线](../trends.md#gpts-基线判读到底怎么才算有搜索量唯一判据源) |
| 用户原话、页面措辞、竞品名称 | [`seo-geo.md` 问法链路](../seo-geo.md#步骤-2探针采样) |
| 搜索结果与竞品页面线索 | [`seo-serp.md` 逐问法 Google 读法](../seo-serp.md#逐问法-google-读法) |
| 词库、sitemap、新词与差集 | [P2 探索与反查](../playbooks/research/p2-keyword-root.md#五个取数动作与编排探索循环) |
| 问法与页面承接证据 | [`stage-2-positioning.md`](../lifecycle/stage-2-positioning.md) |

### 背景取数入口（按需，不另设候选闸门）

| 要补的背景 | 操作入口 | 失败或缺项 |
|---|---|---|
| 站点来历、注册日期、DR、核心词 | `node scripts/demand/domain-profile.mjs <域名>`；支持 `--file` 批量与 jsonl 续跑 | 错误行与 manifest 留证；未知不是零值 |
| 词量等工具读数 | 官方 `gefei-keywords` Skill；接口口径见 [`seo-webcafe.md`](../seo-webcafe.md) | 非成功响应记未取得；KD 的处理只见 [`entry.md`](../playbooks/entry.md#选词判据只看两个) |
| SERP 盘面 | [SERP 取数路线](../seo-serp.md#serp-取数路线)；`serp-query.mjs` 仅为可选兜底 | 报错/超时是盘面没看到，不是盘面空 |
| 总访问与渠道、自然词库、站群关联 | `backlink/scripts/similarweb-query.mjs`、`backlink/scripts/semrush-overview.mjs`、`node scripts/sitedata.mjs --domain <域名>`；能力见 [`provider-capabilities.md`](../provider-capabilities.md) | 登录失效/未渲染记未取得，保留面板原始证据 |
| 趋势测量 | `python3 scripts/gt.py compare "<主词>" --geo <目标国家> --time 12m`；默认 gpts 与校准口径只见 trends 唯一源 | 429、空响应与缺测按唯一源留证 |

采集状态核对：脚本把 `{url,status,body}` 与逐源 `{source,status,rawCount,error}` 留在证据目录的 `manifest.json`；空表先核对逐源状态。成功且 rawCount 为 0 只说明该来源此次无返回，不能扩成整个需求不存在。

社交帖子或收入榜案例要复核整条链路时，不手工拼表也不重写采集逻辑：先用 `boards.mjs trustmrr` 从收入榜发现候选，拿到 TrustMRR 详情链接后交 `revenue-site-audit.mjs` 读公开 `.md`，核验 Stripe、MRR、订阅数、30 天收入与同步时间（boards 发现 → audit 复核）。

```bash
node scripts/demand/revenue-site-audit.mjs \
  --domain <域名> --source-url <原始说法链接> \
  --claimed-visits <声称月访> --claimed-organic-share <声称自然占比> \
  --keyword <主词> --db us --out audit.json
```

`--db us` 只是占位：按目标市场换国家库，见 [`discipline.md`](../discipline.md)「脚本的国家/地区/语言参数默认值不代表全球」。

它顺序调用域名画像、Similarweb 两张报表、Semrush 国家库、sitemap 和 KD 脚本。输出保留 `unavailable`，不把失败写成 0；Semrush 国家库自然流量只并列展示，不和 Similarweb 全球总访问做倍数或渠道占比运算。`--from <目录>` 可离线重整已保存的 `aitdk.json` / `similarweb-*.json` / `semrush.json` / `sitemap.json` / `kd.json`。报告留下页面 URL、as-of 日期、流量类型和原始字段名，渠道行合计不得冒充 Performance 总访问。原始采集文件全部保留在输出 `rawFilesDir`（默认 `.rankup/evidence/demand/revenue-site-audit-<时间戳>/`），`unavailable` = 没取到，不是该站没数据。

脚本只产原始对照数据，verdict 由 AI 下（不输出证实/部分证实/反证与 alerts）。判据：

- `crossChecks.estimateRatio`（AITDK 与 Similarweb 近月估算倍差）> 2 → 两源打架，claimed 值「无法证实」，不许引用较高读数；
- `crossChecks.similarwebPerformanceVsChannelsRatio` > 1.35 → 同一面板两张报表自相矛盾，两个原始字段都保留，不许拿渠道行合计冒充 Performance 总访问；
- 自然占比：claimed 与面板差 ≤5 个百分点算吻合，≤20 算部分吻合，再大是反证；
- MRR：`stripeVerifiedForThisDomain` 为 true 且 `claimedToVerifiedRatio` ≤1.1 算证实；false 一律「无法证实」——Stripe 只证收入规模，不证「靠哪类页面/渠道赚的」。

### ②·五 盘面里有低 DR 站时，先查它的**域名年龄**，再查它的流量

域名年龄与流量只作竞品背景。采集 RDAP 的 `events[].eventAction == "registration"`，记观察日期、页面状态、品牌/非品牌词与流量口径；年龄及页面机会的读法只见 [`seo-serp.md`](../seo-serp.md#逐问法-google-读法)。

【实测 2026-08-24】同一 SERP（一个游戏查询类英文词）里同时坐着两个低 DR 首页：

| 站 | 注册日期 | 年龄 | 引用域 | 真实流量 |
|---|---|---|---|---|
| A（精确匹配域名，DR 0，排 #6） | 2026-05-17 | 3.2 个月 | 108 | 总访问 9/月 |
| B（DR 3，排 #9） | 2025-10-31 | 9.8 个月 | 199 | 总访问 120,417/月，自然搜索占 76.39% |

只看 A 会得出「低 KD 是海市蜃楼」，只看 B 会得出「十个月就能做到九万自然流量」；同一盘面两个相反结论，区别只在年龄。A 的首页 `<title>` 还是 WordPress 默认的 `My Blog`，它根本还没开始做：拿它当稳态天花板读，是把「还没发生」当成「不会发生」。反查对象与补漏方法只见 [P2](../playbooks/research/p2-keyword-root.md#五个取数动作与编排探索循环)；工具 `dr: null` 是未取得，不能计成低 DR 站。

### ②·六·四 Semrush 的自然流量什么时候不能信：先看它的词库分布，再决定信不信总数

面板打架时不要止步于「口径不同」，也不要各信一半。规律：倍差大小与「单个大头词占该站 Semrush 流量的比例」正相关。

【实测】同一批域名 Semrush 自然流量与 Similarweb（总访问 × 自然占比）并排：

| 站 | 第一大词占该站 Semrush 流量 | 该词位次 | 该词量级 | 两源倍差 |
|---|---|---|---|---|
| A | 13% | #3 | 万级 | 0.94×（吻合） |
| B | 58% | #26 | 五十万级 | 1.67× |
| C | 分散，含十万级词在 #6 | — | — | 4.0× |
| D | 72% | #7 | 三十万级 | 12.8× |

机制：Semrush 自然流量是模型（追踪词 × 搜索量 × 位次 CTR 曲线）。排在三十万量级泛型词第 7 位，模型按通用曲线记下大几千次点击；但这类头词真实首页有搜索引擎组件、AI 答案和巨头，第 5–10 位真实点击率远低于通用曲线，面板看不到的访问因为不存在。位次掉到 #26（B）反而不失真，模型给的 CTR 本来就近零。

规则：

1. 拿到域名自然流量后，先拉它的排名词报表看分布，再决定信不信总数。
2. 流量分散在长尾、第一大词占比 < 20% → 可信，可与面板互证。
3. 单个词占比 > 50% 且位次 #5–#10 → 按高估 4–13 倍处理，以面板数为准。
4. 只有一套数时标「未验证」，不把模型输出当观测值。

推论（最常见的误判）：只有关键词模型一套数时，不能说「这个站靠某个大词吃饭」；那是「某词贡献了模型值的 N%」，不是「贡献了真实访问的 N%」。

### ②·六·五 免密钥的两个独立流量佐证，以及一个不必再试的

面板打架时（Semrush 与 Similarweb 常差 2–4 倍）需要测量基础完全不同的第三方；再加一个关键词模型估算器没有意义，它与 Semrush 是同类偏差。下面三个基础各不相同且全部免密钥：

| 源 | 测量基础 | 怎么拿 | 实测结论 |
|---|---|---|---|
| CrUX（Chrome 真实用户） | 真实 Chrome 遥测 | `pagespeed.web.dev/analysis?url=<origin>` 的「真实用户体验」区块 | 最有用。有无字段数据本身就是流量下限；页面标样本量档位（「许多样本」/「少量样本」） |
| Tranco | 多源 DNS 请求聚合 | `curl -s "https://tranco-list.eu/api/ranks/domain/<d>"` | 可用，但必须拿已测过流量的同类站标定再插值，单看排名无意义 |
| Cloudflare Radar | DNS 解析器遥测 | `radar.cloudflare.com` 公开网页 | 这个量级别用：6 个域名 5 个「无排名」（含 2016 年老域名）；分档是 Top-N 粗桶，分辨不出中小站 |

CrUX 一正一反都成立：完全没有 CrUX 数据 → 该站真实 Chrome 流量低于收录门槛（实测一个「排在前十但没人来」的站正是零数据，与其他面板接近零互相印证）；在「许多样本」档 → 舒服地高于门槛，倾向支持高位估算。Google 没有公开这个档位的绝对阈值，只能用于「更接近哪一端」的定性判断，当区间约束，不当测量值。

### ②·六·六 要密钥之前，先问这个数据有没有网页版

取数优先级里「HTTP API」排在「浏览器」前面，前提是上一级可用；API 需要一把我们没有的钥匙时，它对我们就是不可用的那一级，而浏览器往往已有访问权。

【实测教训】一次调研连续把四个源判为「需要申请密钥」（SERP 查询、Chrome 真实用户数据、DNS 遥测、代码搜索），实际全部有公开网页版，用户已登录的浏览器直接读得到。同一数据源，脚本裸调 RPC 被 302 到机器人验证页，真实浏览器毫无阻碍。

判据：这个数据有没有一个人能用眼睛看到的网页？有 → 浏览器就是可用路径，不要去要钥匙。真正需要密钥的只有完全没有网页形态的服务，以及网页版做不了的大批量拉取。

### ②·七 别按「词数」规划页数——查竞品的 sitemap，看它用几页吃了多少词

规划工具站容易掉进两个极端：盯几个头部词做几页，或以为要堆几百页做长尾。去看已跑通的竞品实际用了几页。

【实测 2026-08-24】某个 9.8 个月的工具站 sitemap 只有 16 个 URL，却排着 911 个关键词、拉六位数月访问，平均一页吃约 57 个词：那些词在关键词工具里是不同的行，在用户那里是同一个问题（「我在这游戏上浪费了多少时间」有五六种说法，一页全接住）。这推翻了按「1 站 5 词」建模的结论：换成真实结构（少量页面 × 每页一整簇近义词），需求量回到可达范围。

```bash
node scripts/demand/sitemap-diff.mjs --domain <竞品域名>     # 页数与 slug 词频
node backlink/scripts/semrush-overview.mjs --domain <竞品域名>   # 关键词总数
```

页数与词数保留为竞品结构背景；页面规划只见 [`stage-2-positioning.md`](../lifecycle/stage-2-positioning.md)。首次 sitemap 采集保留快照，后续复用 added/removed 差分观察扩页。

### ②·七·二 哪些词该进同一页：判据是 SERP 首页重不重合

意图核验只见 [`seo-serp.md`](../seo-serp.md#逐问法-google-读法)，问法簇与页面映射只见 [`stage-2-positioning.md`](../lifecycle/stage-2-positioning.md)。

### ②·六 拆渠道时，两个面板的口径必须各用各的，不能交叉相减

判断「某站流量是不是来自搜索」必须用同一面板内部的渠道构成，不能拿 A 面板的自然流量比 B 面板的总访问：那是两套测量体系。

【实测教训】曾用「Semrush 自然流量」对比「Similarweb 总访问」得出「这批站的大流量都不来自搜索」；改用 Similarweb 自身渠道构成重算后同一批站：

| 站 | Semrush 自然（先前用的） | Similarweb 自然搜索访问（正确口径） | 倍数 |
|---|---|---|---|
| 计算器站 | 16,900 | 61,705 | 3.7x |
| 竞技数据站 | 22,300 | 79,707 | 3.6x |
| 存档编辑器站 | 44,800 | 88,791 | 2.0x |

结论反转：这些站搜索占比其实相当高。跨面板相减系统性地把搜索占比压低 2–4 倍，且方向正好诱导出「SEO 没用」的错误结论。两条硬规则：判断渠道构成用 Similarweb 的 channel mix（内部自洽）；判断绝对量级两个面板各报各的，并排列出、各自标注，不做算术运算。

上表「Semrush 自然」还欠一层标注：是哪个国家库。`semrush-batch.mjs` 的域名自然流量永远是 `--db` 那一个国家的估算，不传也不是全球合计；`semrush-overview.mjs`（2026-09-13 起）不传 `--db` 默认全球库，传了才是该国估算。两个脚本口径不一致，引用前先确认用的哪个。与 Similarweb（默认全球）并排前，先看该站目标国流量占比：占比越低，两边倍数里地理错配贡献越多，容易与「渠道口径不同」混在一起。先核实地理范围对齐，再按渠道与绝对量两条规则核实。

### ⓪-前置：如果候选是「要注册的新域名」，先过三步闸门

域名画像入口查的是「已存在的站什么来历」；手上是打算注册的域名时，先过下面三步，顺序不能换，一步不能省：

| 步 | 动作 | 它排除什么 | 别的方法看不看得见 |
|---|---|---|---|
| 1 | `whois -h <该 TLD 的注册局 whois 服务器> <域名>` | 注册局保留名单 | RDAP 完全看不见 |
| 2 | IANA bootstrap 给出的 per-TLD RDAP 端点，404=未注册 | 已被注册 | whois 也能看，RDAP 更规整 |
| 3 | 注册商结算页看该域名自己的价格行 | 溢价档（注册价=续费价，可到常规价的数十倍） | 前两步都看不见 |

三条各自独立，任何一条单独通过都不等于「能买」。

【实测教训 2026-08-24】某 TLD 的 28 个通用英文词候选，RDAP 全部 404 按「未注册」报成可注册；whois 直连注册局后 23 个返回 `Second level domain name is reserved.`。报告读起来自洽（RDAP 权威、确实 404），真下单才暴露。另一类：某商业注册局把旗下短通用词整片划进溢价档，RDAP 同样 404，结算页却是常规价 25–100 倍年费且注册价与续费价相同。

操作细节：

- `whois` 不带 `-h` 会回退到 IANA 的 TLD 记录，里面永远有一行 `domain: <TLD>`，于是每个域名都像被注册了；必须显式指定注册局服务器。
- 注册商结算页多为瀑布流，域名与价格在纯文本里相邻，但相邻价格也可能属于下一个域名；必须按 DOM 结构取（找 textContent 精确等于该域名的叶子节点，上溯若干层取 innerText），不按文本切片。
- 最省事的交叉验证：看主流注册商搜索结果页，保留域名显示 `TAKEN / Make offer`，可注册的显示 `$X/yr · Add to cart`，一屏覆盖三条。

能注册之后还有两件事要核（【实测】2026-08-24，单项目，待第二个项目复现）：

- 有资格限制的 TLD 可能事后挑战：`.name` 要求个人名称（法定姓名、常用名或持有商标权的角色名），注册时不前置校验，事后可被资格争议程序（ERDRP）挑战；买得到不等于拿得稳，选这类 TLD 先读注册局的资格政策；注册局若在收缩该 TLD 功能（如申请停止三级域名注册）也算减分信号。
- 域名在 X/Twitter 会不会自动变成链接，以开源 `twitter/twitter-text` 为准：gTLD 白名单 `js/src/regexp/validGTLD.js`，ccTLD 在 `conformance/tlds.yml` 的 country 段，无协议裸域名规则在 `rb/lib/twitter-text/extractor.rb`（gTLD 与 ccTLD 一视同仁）。取这些文件按文件大小确认下载成功：路径写错拿到十几字节的 404 文本，会被误读成「该 TLD 不在白名单」。

### 域名有没有黑历史：用 Wayback CDX 自证，不要只信 AI 总结

带 LLM 总结的「域名前世」类工具取数失败时不报错，而是把「没取到」叙述成「不存在历史」，结论读起来完全正常。

```bash
curl -s "http://web.archive.org/cdx/search/cdx?url=<域名>&matchType=domain&output=json&filter=statuscode:200&collapse=timestamp:6"
curl -s "http://web.archive.org/web/<timestamp>id_/<url>"   # 取当年内容判断用途
```

实测：某工具断言一个域名「Internet Archive 中无任何历史快照」，CDX 直查是 41 条 200 快照、跨 2002–2010，且能取回当年正文判断它当初是正经站还是停放页/灰产。

### ⓪ 这一步的供应商选择

流传的做法是用某个域名数据面板的插件查四个字段；实测该面板已没有域名查询功能（只剩 AI 文案生成器，猜的端点全 404），官方 API 需付费令牌。脚本给两个 provider：

| provider | 拿什么 | 代价 |
|---|---|---|
| `--provider webcafe`（默认） | 注册日期 / 站龄 / 月访问 / DR / 环比 / 核心搜索词 / 月度曲线 | 经官方 gefei CLI 的 `domain_overview`，当前 2 积分/域名（以官方目录为准），扣余额，不用网站每日赠送额度；缺失字段为未知，JSON 保留 null |
| `--provider tabapi` | 月访问 / 流量来源 / 地区 / 核心词 / WHOIS / RDAP / 反链 | 需付费令牌 `TABAPI_KEY`，按 credit 计费 |

`--provider webcafe` 默认 spawn 官方 `~/.claude/skills/gefei/scripts/webcafe.mjs domain_overview`（旧域名取数端点与浏览器配额通道已移除）。大站和中小站实测覆盖注册日期、站龄、访问、DR、环比、渠道、核心词（含品牌/导航标记）与月度曲线，保留原输出结构；不声明其他域名都有数据，也不声明与旧端点逐值同源。凭据只由官方 CLI 管理；缺失数值保留 null、表格显示未知。

流量结构（搜索占比 / 直接访问占比）拿不到时，退到 Similarweb 渠道构成补这两格，只补经营背景，不据此另设选词阈值。口径标注与跨面板比较见「②·六 拆渠道时」；不要把供应商默认国家库当全球。

### 常用的筛选阈值：判据在裁定集，不在这里

现行裁决只见 [`entry.md`「选词判据：只看两个」](../playbooks/entry.md#选词判据只看两个)。

---

## 十·五、「能排上去」和「能赚钱」是两个独立命题 → 判据见裁定集

历史经营案例见 [`experiences/demand-judgment.md`](../experiences/demand-judgment.md)「第六条」，不承担候选裁决；现行立项裁决只见 [`entry.md`「判读」](../playbooks/entry.md#4--判读)；流量、渠道与收入按本文件取数入口留作规划背景。
