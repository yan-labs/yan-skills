# 需求挖掘数据源：源 → 脚本路由表

用户说「找几个关键词」「挖点需求」「最近有什么能做的」「找个新方向/新词的工具站」时从这里入手。本文件只回答一件事：要这个信号，跑哪条命令。

- 候选的验证顺序与裁决只见 [`playbooks/entry.md`](playbooks/entry.md)；全部调研工具与额度见 [`research-toolkit.md`](research-toolkit.md)。
- 历史来源经验见 [`experiences/demand-discovery.md`](experiences/demand-discovery.md)，不作裁定集。

脚本都在 `<rankup-skill-dir>/scripts/demand/`，Node 22、零第三方依赖，支持 `--help` / `--json` / `--out <file>`（`new-launches` 用 `--snapshot-dir` 代替 `--out`）。

> 取数路径 2026-08-23 逐个实请求验证过，之后脚本经三波去判决化重构：已删除全部 verdict 与阈值分档（`level`、`belowFloor`、`strength` 等字段不存在），失败改为落 `{url,status,body}` 现场并在 manifest 逐源记状态。取数路径仍成立但输出形状变了：本文描述某脚本「会输出什么」时，以 `--help` 和实际产物为准，冲突时信脚本。工具当前行为看 [`capability-map.md`](capability-map.md)。

## 一、先决定：你现在缺的是哪一类信号

| 你想知道 | 去第几节 |
|---|---|
| 谁已经收到钱了 | [二](demand-sources/revenue-and-ads.md#二谁已经收到钱了) |
| 谁在用哪个支付网关（长尾反查） | [二·五](demand-sources/revenue-and-ads.md#二五长尾支付网关反查) |
| 谁在花钱买流量 | [三](demand-sources/revenue-and-ads.md#三谁在花钱买流量) |
| 谁做了但没做好（差评） | [四](demand-sources/users-and-launches.md#四谁做了但没做好差评矿) |
| 谁在为这件事付外包费 | [五](demand-sources/users-and-launches.md#五谁在为这件事付外包费) |
| 正在冒出来的新产品 | [六](demand-sources/users-and-launches.md#六正在冒出来的新产品) |
| 持续涌现新词的平台 | [七](demand-sources/users-and-launches.md#七持续涌现新词的平台) |
| 用户的原话（许愿与吐槽） | [八](demand-sources/users-and-launches.md#八用户的原话) |
| 竞品正在往哪儿下注 | [九](demand-sources/competitors-and-roots.md#九竞品正在往哪儿下注) |
| 盯上了一个跑通的站，想拆整个站群 | [九·二](demand-sources/competitors-and-roots.md#九二一个站背后的整个站群) |
| 没有方向，只有一个词根 | [九·五](demand-sources/competitors-and-roots.md#九五从词根出发) |
| 正在上涨的新站（平台子域名监控） | [九·三](demand-sources/competitors-and-roots.md#九三平台子域名监控certificate-transparency) |
| 跨平台自动补全扩词 | [九·七](demand-sources/competitors-and-roots.md#九七跨平台自动补全扩词) |
| 同行已经把答案写出来了，我只是没去读 | [九·八](demand-sources/competitors-and-roots.md#九八已经有人替你调研过了哥飞社区) |
| 搜索结果页采集入口 | [一·五](#一五先亲眼看一遍搜索结果首页多引擎实勘) |
| 拿到候选之后怎么验证 | [十](demand-sources/validation-chain.md#十候选验证链路) |
| 经营背景与历史案例 | [十·五](demand-sources/validation-chain.md#十五能排上去和能赚钱是两个独立命题--判据见裁定集) |

新品同词与跨周观察用 `new-launches.mjs`（TAAFT `/just-released/` + Toolify new），[命令与口径](demand-sources/users-and-launches.md#新品快照与多站同词候选)。

来源产物汇成候选域名或词表，保留来源 URL、日期、国家/语言、原话或实际页面措辞与采集状态；移交见第十节。

```bash
# 多个榜单合流成去重域名清单
node scripts/demand/boards.mjs traffic-cv --json \
  | jq -r '.[].domain' | sort -u > /tmp/candidates.txt
```

---

## 一·五、先亲眼看一遍搜索结果首页（多引擎实勘）

搜索结果页采集在验证主线中的位置只见 [`entry.md`](playbooks/entry.md#3--流水线)。

### 至少搜这几个，且知道哪些不是独立样本

| 来源 | 采集入口 | 用途与覆盖说明 |
|---|---|---|
| Google | `opencli browser <描述性会话名>` 打开目标问法的结果页 | 主线 Google 证据 |
| Bing / DuckDuckGo | 对应引擎的结果页 | 补充；DuckDuckGo 网页结果主要来自 Bing，不算两份独立索引 |
| Brave Search | 自有结果页 | 按需补充独立索引视角 |
| 目标市场本地引擎 | Naver / Yandex / 百度 / Seznam 等 | 补充当地表达与分发背景 |
| AI 搜索 | 对应产品的原始回答与来源链接 | 补充引用线索；ChatGPT 推荐采样只见 [`seo-geo.md`](seo-geo.md#步骤-2探针采样) |

### 怎么搜才算数

Google 实勘、市场参数、浏览器操作与结构化接口的证据边界只见 [`seo-serp.md`「逐问法 Google 读法」](seo-serp.md#逐问法-google-读法)。

### 每个引擎记下这七样

记录字段只见 [`seo-serp.md`「逐问法 SERP 卡」](seo-serp.md#逐问法-serp-卡)。

### SERP 盘面怎么读（`serp-query.mjs` 的派生计数）

采集顺序见 [SERP 取数路线](seo-serp.md#serp-取数路线)；`node scripts/demand/serp-query.mjs "<问法>"` 仅作可选 API 兜底；计数、意图和任务缺口读法只见 [`seo-serp.md`](seo-serp.md#逐问法-google-读法)。采集字段 `domainMatch` 只按域名主标签的关键词词素匹配，命中不等于专营，品牌名站也可能漏判，保留原始结果供回读。

### 引擎之间不一致，本身就是结论

差异随来源记录，裁决只见 [`entry.md`「判读」](playbooks/entry.md#4--判读)。

## 分册索引

文字里写「`demand-sources.md` 第 N 节」的指针按下表找文件，一次任务只读需要的分册。

| 原节号 | 文件 |
|---|---|
| 二、二·五、三（谁收到钱 / 支付网关反查 / 谁买流量） | [`demand-sources/revenue-and-ads.md`](demand-sources/revenue-and-ads.md) |
| 四～八（差评 / 外包 / 新产品 / 新词平台 / 用户原话） | [`demand-sources/users-and-launches.md`](demand-sources/users-and-launches.md) |
| 九、九·二、九·三、九·五～九·八（竞品下注 / 站群 / 子域名 / 词根 / 反查 / 自动补全 / 哥飞社区） | [`demand-sources/competitors-and-roots.md`](demand-sources/competitors-and-roots.md) |
| 十、十·五（候选验证链路 / 能排上去 ≠ 能赚钱） | [`demand-sources/validation-chain.md`](demand-sources/validation-chain.md) |
| App 市场证据、十一令牌、十二维护契约 | 本文件 |

## App 市场证据与原生分发

用于 `research.md` App 分支；产品形态不限，包括 macOS、iOS、iPad App 与 Web/SaaS 按任务选择，不交付 Android App，Android 只作参考。每条指标带 store/platform/country/window/source/is_estimate/gross_or_net/access_status，不适用写 N/A，未取到写 unknown/null，不把缺数据补成零。

| 要验证什么 | 公开竞品事实/估计 | 自有或获授权后台 | 不能推导什么 |
|---|---|---|---|
| 商店搜索需求 | 目标国家/设备实际搜索结果、关键词相关性、ASO 相对热度 | 商店搜索来源的展示、下载、转化 | 相对热度不是月搜索次数，不能用 Google Trends 锚点换算 |
| 榜单与历史 | 同国家/设备/类别/免费或付费榜的日期快照、持续位置；历史取决于权限 | 与活动/版本/获取数据对照 | 单日冲榜不证明长期需求；排名不能乘固定系数变安装或收入 |
| 下载/安装量级 | Appfigures/AppTweak 等明确标注的模型估计，核查平台覆盖 | 首次下载、重新下载、安装分别记录，按原报告定义 | 评分数不是安装数；同账号多设备、更新与重装不等新用户；iOS 估计不能借给 Mac |
| 价格、IAP 与订阅 | 地区价格、周期、试用、解锁点、是否存在付费产品 | 试用转付费、付款人数、续订/退款与交易明细 | 开价/有 IAP 不是成交；试用、活跃订阅不等付费人数 |
| 收入 | 平台核验的经营数据或有出处的估计；开发者自述单列 | Sales、Proceeds、结算/到账各按原定义对账 | 榜单/价格/下载不等收入，收银台引荐不等成交；毛收入与净所得不能混比 |
| 评分/评论增量 | 同地区、版本、日期快照与新增书面评论；找任务、失败、替代、付费原话 | 反馈与版本/客服记录 | 评分可能重置；均分/好评率不是留存，评论数不能按固定比例推安装 |
| 使用与留存 | 有出处的公开披露/研究仅作有限证据，缺项未知 | 固定 cohort、D1/D7/D30、分母、窗口、平台与来源；注明分析同意覆盖 | 下载不等活跃，订阅续订留存与 App 使用留存不同；未开发候选不要求先有自家留存 |

取数入口：`appstore-charts.mjs --lookup` 取榜单及价格/评分，`reviews-mine.mjs --source appstore` 取评论；二者不提供竞品真实下载或留存。公开竞品先读商店页与现成榜单，再查第三方估计。Appfigures、AppTweak 有公开/免费与付费深度差异，先查当前账号权限、平台和时间窗；不能因可免费注册就声称历史全可用，也不要未查就说全部付费。Sensor Tower、七麦、点点等按官方当前覆盖与权限核验，未实跑不记已配置。不新增或杜撰私有 API。方法定义与权限复查入口：

- [Apple 商店评分与评论](https://developer.apple.com/app-store/ratings-and-reviews/)；[Apple Analytics 指标](https://developer.apple.com/help/app-store-connect-analytics/reference/metrics-definitions)：下载/安装与分析同意覆盖、Sales/Proceeds 按各指标定义分列。
- [Apple Sales and Trends](https://developer.apple.com/help/app-store-connect/reference/reporting/sales-and-trends-metrics-and-dimensions)：Units、付款/续订事件与付费人数口径不同，不机械合并报表。
- [Apple Ads 指标](https://ads.apple.com/app-store/help/reporting/0023-reporting-options-and-definitions)：Search Popularity 是相对热度，按当前量表记录，非搜索次数；查看现有数据不授权投放。
- [Appfigures 权限](https://appfigures.com/platform/pricing)、[AppTweak 估计方法](https://www.apptweak.com/en/aso-blog/app-download-revenue-estimates)、[历史图权限](https://help.apptweak.com/en/articles/4785076-compare-downloads-estimates-with-competitors)：估计不是账本，先核国家、设备、月份及收入是否含广告/站外支付。Mac 榜单支持不自动意味着 Mac 竞品下载估计可用。

**macOS 直销另开一行**：Mac App Store 不能代表全部 Mac 市场，见 [Apple macOS 分发](https://developer.apple.com/macos/distribution/)。自有产品串联下载→首次启动/激活→完成任务→付费→留存/退款的原始事件和支付记录；DMG 请求、重复下载、Sparkle 更新流量不能计为独立用户。竞品无授权后台时，用公开价格/用户原话/可信经营披露分级，真实安装、激活、收入、留存留未知，不能从网站访问估成事实。

**Appfigures 公开快照**：从站内搜索结果或公开应用页确认 Appfigures product ID（不是 Apple App ID），用 `https://app.appfigures.com/reports/app-profile/<product-id>?dates=last-month`。复用兄弟 `opencli/scripts/appfigures.mjs --product-id <id> --out-dir <目录>`，读取实际页面的 Est. Downloads、Est. Revenue (After Fees)、地区/月份与新评分卡片；`Not Available` 留空，`<$5K` 保留为严格上限区间，不能输出为收入 5000。每次核对显示的是 iOS 还是包含 Google Play 的统一应用。历史/关键词页若出现登录墙或 Loading 占位，不采占位排名；公开概览可读不代表深度报表已获授权，控制应用有数也不保证每个长尾应用有估计。下载页若说明多数买断付费应用不提供下载估计，记为该提供方的覆盖缺口，不归因于未登录或无需求，也不靠升级承诺解决；收入有数仍需核查国家覆盖和估计口径。登录后另查关键词表，Popularity、Competitiveness、# Apps 与应用排名分别记录，不当月搜索次数或 SEO KD。结果截断保留条数/限制；竞品跟踪可用额度与套餐升级分开核验。

**Mac 安装代理渠道**：先在 [Homebrew Cask](https://formulae.brew.sh/cask/) 找产品的实际 token，再读 `https://formulae.brew.sh/api/cask/<token>.json` 的 `analytics.install`（30/90/365 天）与 `generated_date`。这是启用 analytics 的 Homebrew 安装事件样本（用户可退出统计），不是全渠道下载、独立用户或付款人数；窗口相互重叠不能相加，未收录或缺失不记零。结合开发者官网价格、Mac App Store 评论和有出处的经营披露判断，实际值、估计值和代理指标分列。

App 证据的移交与边界只见 [`research.md` App 分支](playbooks/research.md#app-市场验证分支)；本表负责采集字段与口径。

---

## 十一、令牌与登录态

需要凭据的源，键名放 `<rankup-skill-dir>/.env`（`KEY=value`，已被 gitignore 排除并由 `scripts/validate-rankup.mjs` 断言不被 git 追踪），读取顺序环境变量优先再退到 `.env`；统一规则见 [`discipline/tokens.md`](discipline/tokens.md)。

| 键名 | 谁用 | 没有会怎样 |
|---|---|---|
| `GITHUB_TOKEN` / `GH_TOKEN` | `github-trending`（search/issues）、`github-skill-search` | trending 照跑；search 降到 10 次/分；code search 不可用，脚本提示改 `--mode repo` |
| `REDDIT_CLIENT_ID` / `REDDIT_CLIENT_SECRET` | `reddit-wishes` | 自动降级 RSS，能跑但慢且没有 score |
| `SERPER_API_KEY` | 可选兜底 `serp-query` | 按 [SERP 取数路线](seo-serp.md#serp-取数路线)继续浏览器采集 |
| `PRODUCTHUNT_TOKEN` | `boards.mjs producthunt` | 自动降级到浏览器路径（本来就更全） |
| `IGDB_CLIENT_ID` / `IGDB_CLIENT_SECRET` | `game-newtitles --source igdb` | 清晰报错；其余 game 源不受影响 |
| `TABAPI_KEY` | `domain-profile.mjs --provider tabapi` | 默认 webcafe 经官方 gefei CLI（需其已有授权，按积分余额计费），不需要 TABAPI_KEY |

需要登录态（不是令牌）的只有两处：闲鱼，以及 `payment-referrers.mjs similarweb` 依赖的数据面板。其余「必须真实浏览器」的源（Trustpilot / G2 / Capterra / Fiverr / Upwork / PH / Toolify / SteamDB / chrome-stats）都不需要登录，只是要绕过反爬质询。

### 浏览器纪律

走 OpenCLI 的脚本遵守 `opencli` Skill 的会话规则：一个会话一个标签页、会话名描述性且带并发后缀、默认 `--window background`、用完 `close`、sub agent 不跑 `cleanup`；本目录脚本已在 `finally` 里自动 close。

会话名不许是字面常量：两个 agent 同跑会共用同一标签页，各自读回对方页面，导航报成功、数据是别人的、全程不报错。脚本统一走 `sessionName(base)`，后缀取 `OPENCLI_SESSION_SUFFIX` → `CLAUDE_CODE_SESSION_ID` → `CLAUDE_CODE_HOST_SESSION_ID`（整个桌面端共用，只能垫底）→ `ppid`；Bash tool 里绝不用 `$$`。

不要用 `opencli doctor` 的文案或退出码判断桥能不能用：doctor 有任何 Issue 就不再打印「Everything looks good」，哪怕三行全 `[OK]`（匹配这句话会静默降级回 RSS，输出少「赞 / 评论数」两列且不报错）；扩展断连时退出码依然是 0，状态只写在 stdout（曾有脚本按「退出非 0 才算坏」判断，条件永远不成立，后续无超时调用挂死、零输出）。判据只能是具体的 stdout 行（`[OK] Connectivity`）。

---

## 十二、维护契约

- 每个源的取数路径都会坏（改版、反爬升级、API 下线是正常损耗）。坏了修脚本，不绕过去手工点一遍：手工结果不可比，下次还得再摸。
- 修完更新脚本头部注释的已验证日期，把失败原因写进去。
- 「空」不等于「坏」：平台会在反爬启发式下主动降级结果，也会用 200 + 空 body 代替 404。换个查询词、在普通标签页里肉眼看一下，能复现再进修复流程。
- 新增源时先按第一节判断它属于哪类信号，再决定放进哪节：按「回答什么问题」分类，不按站点类型分类。
