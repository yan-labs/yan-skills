# 需求数据源 · 谁已经收到钱了与谁在花钱买流量

> 来自 [`demand-sources.md`](../demand-sources.md) 第二、二·五、三节。候选验证顺序与裁决只见 [`entry.md`](../playbooks/entry.md)。

## 二、谁已经收到钱了

收款记录用于发现产品、用户任务与候选词；别人的收入不直接证明你的候选成立。

| 源 | 拿什么 | 取数方式 | 需登录 | 脚本 |
|---|---|---|---|---|
| Stripe 引荐流量榜 | 前 20 名官方取数；全榜与新进筛选保留旧入口（未重验）；域名、月引荐量、名次、份额、环比、新进/重返；单站历史范围 2024-01 至 2026-08（32 个月） | 官方分支每业务调用 1 积分；旧全榜沿用原不计每日配额记录，当前状态未重验 | 官方 CLI 授权 | `scripts/demand/stripe-referring.mjs`（含派生指标，缺失值为未知） |
| traffic.cv 流量榜/收入榜 | 名次、域名、月访问量与环比、Stripe 结账量、域名注册时间、TopKeywords | 纯 HTTP（解析 Next.js RSC flight） | 否 | `scripts/demand/boards.mjs traffic-cv` |
| TrustMRR | MRR、30 天营收、总营收、增速、每访客收入（Stripe 实连） | 纯 HTTP，首页一次带回 5 个榜各 100 条 | 否 | `scripts/demand/boards.mjs trustmrr` |
| Apple App Store 榜单 | 名次、App 名、开发者；`--lookup` 补价格/评分/评分数/品类；`--list-genres` 枚举品类 id | 公开 RSS JSON（脚本自动选新旧两套） | 否 | `scripts/demand/appstore-charts.mjs` |
| Google Play 真榜单 | 名次 + 名次涨跌、评分、总安装、近 30 天安装估算，分国家分品类 | 纯 HTTP，从第三方榜单站取（Google 侧走不通，见下） | 否 | `scripts/demand/gplay-charts.mjs --ranking top_free\|top_paid\|top_grossing\|top_new_free\|top_new_paid` |
| Google Play 商店页 | 包名、App 名、评分、安装量区间（无名次） | 公开 HTML（脆） | 否 | `scripts/demand/gplay-charts.mjs`（默认模式） |

### 收入数字该信谁

三个源给的「收入」不是一回事，只有一个能当数字用：

| 源 | 口径 | 怎么用 |
|---|---|---|
| TrustMRR | Stripe 实连的 MRR / 营收 | 唯一能当数字用的 |
| traffic.cv | 流量榜 + 自有 revenue 榜 | 定性信号 |
| Toolify | 检测到支付平台 + 按访问量排 | 只能说明「这站在收钱」 |

三家域名集合几乎不相交，是互补的候选池，不是互相校验的三份证据。

### 派生指标：到达付费页比例

```
到达付费页比例 = 支付页引荐流量 ÷ 网站总访问量
月营收估算   ≈ 月访问量 × 到达付费页比例 × 支付成功率 × 客单价
```

`stripe-referring.mjs top --enrich`（每域名画像额外 2 积分，或用 `--visits` 本地映射）已内建这两个计算（支付成功率与客单价作参数）。读表时「月总访问」一列的 `—` 只表示没请求过（没开 `--enrich` 也不在 `--visits` 映射里）；`失败(http_429)` 才是请求了没取到，配额耗尽的行不许读成「这个站没有总访问量数据」。

【实测】月营收公式里的总访问量会自己约掉：月访问 × (Stripe 引荐 ÷ 月访问) × 支付率 × 客单价 ≡ Stripe 引荐 × 支付率 × 客单价。补总访问量不会让营收估算更准，它的价值是算出到达付费页比例这个独立的流量质量诊断指标：

| 实测样本 | 到达付费页比例 | 读法 |
|---|---|---|
| 某头部 AI 视频站 | 8.60% | 流量筛得准，进来的人就是要买的人 |
| 某巨头支付品牌自身 | 0.27% | 靠体量硬砸，转化极低 |

能进引荐榜的站本身是优等生，比例不是行业平均值；估算一律取保守值。

### 已验证的坑

| 坑 | 实测 |
|---|---|
| Apple 新版 RSS 没有畅销榜 | `top-grossing` 直接 404，也不支持 genre 段。要 grossing/分类走旧版 `itunes.apple.com/rss`，且必须跟随 302；旧版没有弃用告示（Apple 的 genres 接口仍在下发这套 URL），是当前最优路 |
| 两套 RSS 的深度硬上限都是 100 | 旧版 250 起 400，新版 150 起 500，拿不到 Top 200；`ws/charts` 只回 resultIds 且同样卡 100 |
| Google 侧真榜单未脚本化（2026-08-24 部分翻案） | `batchexecute?rpcids=vyAe2` 确实下发 50 条有序包名（请求 base64 token 明文是 `topselling_free_<CATEGORY>`，认 `gl`），PRODUCTIVITY/US 前三与第三方榜单站一字不差；但 DOM 恒为空，且 8 次干净尝试只命中 2 次、触发条件复现不出，所以生产路径仍走第三方榜单站 |
| 第三方榜单站的两个坑 | 约 7 次连续请求后 429；分品类页比总榜少一列（脚本已改成从末尾倒着数） |
| Google Play 商店页的 `position` 不是名次 | 只是版面顺序；要名次必须用 `--ranking` |
| Toolify 的「收入榜」不给收入 | 真实 URL `/Best-AI-Tools-revenue`，实为「检测到支付平台的 AI 工具」按月访问量排序（站方文案自己承认）；`__NUXT__` 全字段匹配 `rev\|mrr\|arr\|income` 的只有评论数与评分。有价值的字段是支付平台 |
| Toolify 与 traffic.cv 用同一份上游数据 | 五个域名访问量逐位相同（197,235,347 ↔ 197.24M）；互相「交叉验证」等于自证 |
| TrustMRR 的 `revenuePerVisitor` 分母不是站点流量 | 反推某站得 9 个访客，而它在流量榜上是 73.45K；不能当流量归一化指标 |
| TrustMRR 榜单里 `website` 恒为 null | 域名要再打 `/startup/<slug>`，故 `--resolve-domains` 默认关 |

---

## 二·五、长尾支付网关反查

不要只盯最大的网关。专精小微商户的网关，用户多是个人开发者或极小团队，反查它们的引荐来源可补到大网关榜单之外的候选；商户规模小不等于产品可复刻。已覆盖 11 个网关（含国内无执照场景常用的两家），两条路互补：

| 路径 | 拿什么 | 取数方式 | 需登录 | 命令 |
|---|---|---|---|---|
| SERP 指纹反查 | 引用某网关结账域名/徽标的候选站 + 证据 URL | 官方 raw `serp(q/gl/hl)`，2 积分/查询；默认 us/en | 否 | `scripts/demand/payment-referrers.mjs serp <网关>` |
| Similarweb 引荐流量 | 给某网关送流量的域名清单 | 面板 + OpenCLI 驱动已登录 Chrome，有配额 | 是（面板登录态） | `scripts/demand/payment-referrers.mjs similarweb <网关>` |

实测规模：Similarweb 一条查询能列出某中型网关 90 个引荐域名、另一家 29 个。

### 已验证的坑

- Similarweb 份额没能可靠配对（域名数与百分比数不等，如 29 个域名对 37 个百分比），脚本数量不等时放弃配对并说明：错位的份额比没有份额更危险。
- Brave 搜索通道对这类指纹查询基本无效；脚本已迁官方 raw SERP 并保留逐查询状态。
- 失败留现场：serp 逐 query 在 manifest 记状态（查询失败 ≠ 没人引用这个网关）；similarweb 白屏/超时先把截图+页面文本落进证据目录再退出，标签页留在原地供人工排查。

---

## 三、谁在花钱买流量

持续投放用于发现广告主、素材与落地页；公开投放记录不提供成本与收入，不能据此确认 ROI。

| 源 | 拿什么 | 取数方式 | 需登录 | 脚本 |
|---|---|---|---|---|
| Google 广告透明度中心 | 广告主、在投广告数区间、相关网域、素材、落地域名、首末投放日 + 已跑天数 | 内部 JSON RPC，纯 curl 可打，无 token 无 cookie | 否 | `scripts/demand/ads-transparency.mjs advertisers <词>` / `creatives --domain <域名>` |

核心列是 `daysRunning`（素材已跑天数，观察投放持续性）。拿到落地域名后，按[候选背景核对](validation-chain.md#十候选验证链路)补站点与词的来源证据。

边界：单次上限 100 条；翻页 token 不可复用。每次 RPC 的请求形状（`f.req` 原文）与响应体都原样落进证据目录（成功也落）：这是逆向端点，0 条结果时先开现场，分清是真没人投还是协议变了/请求形状被拒。搜索框只按广告主名称或落地域名做子串匹配，不支持按关键词/投放意图搜：能回答「这个域名在不在投广告」，不能回答「谁在竞价这个词」；后者查不到是工具能力缺失，不是没有广告主。

国内投放侧（内容平台素材库、短视频投放平台）没有可自动化的公开入口，属人工动作。

### 另一条入口：谁在给应用商店买词（手工，但便宜）

广告透明度中心覆盖网页广告主；想看谁在给 App 买搜索词，哥飞 2024-08-22 在群里给过一条路（`chat-search "付费搜索"` 可复现原话）：

1. Similarweb 输入 `apps.apple.com`，在「自然搜索」下方找「付费搜索」，就是正在给 App Store 落地页投广告的关键词与广告主，分桌面/移动两份。
2. 看到投得猛的 App 记下 App ID，拼 `https://app.sensortower.com/overview/<ID>` 查真名与收入（App 会改名，商店搜不到但 ID 不变）。
3. 广告词里混着品牌词和需求词，要的是需求词。

它给的是「有人愿意为这个词付点击费」，与第二节收款记录口径不同；交叉命中可补候选背景，不能替代入口验证。没有脚本（Similarweb 那一屏要登录且是图表渲染）。
