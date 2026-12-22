# 候选方向 · 候选生成器与工具清单

> 本文件只讲采集工具及其边界；来源分流只见 [demand-sources.md](../../demand-sources.md)，主词出现后按 [entry.md](../entry.md)验证和裁决。

## 9 · 候选生成器（闸门体系之外）

标题为兼容入口；本节回答候选怎样采集，不设来源前筛。

### 领先指标法

【经验】买量和榜单可作为搜索量之外的早期候选线索，不据此推断市场已被铺满或未来一定有量。

有人持续买量 → 值得查需求和转化；投放不证明 LTV 撑得住成本，也不保证未来有搜索量。采集记录：谁在买量/冲榜、对应任务、产品/开发者、来源与日期；范围和经营观察交给 [selection.md](../selection.md)，主词出现后移交 [entry.md](../entry.md)。

没有广告只说明此来源未发现投放线索，不替代入口验证。这里采集他人的投放行为；是否自行买量由用户明确的执行范围决定。

### App 需求与交付平台

App 榜单提供候选，不证明市场已验证。macOS、iOS、iPad 可直接作为交付平台；不要强行转成 Web SaaS。Android 只作跨平台需求参考，不作为开发交付。商店与原生渠道采集见 [research.md 的 App 分支](../research.md#app-市场验证分支)；关键词与立项判读只见 [entry.md](../entry.md#4--判读)。

### 脚本化工具：`scripts/select/leading-indicator.mjs`（候选生成）+ `scripts/select/gate-runner.mjs`（闸门判定）

`leading-indicator.mjs` 的 `scan --source ads|appstore|gplay|stripe` 调用对应 demand 脚本，落盘去重；`report` 提供聚类、巨头标记、工厂识别和导出，参数见其 `--help`。这些标记描述采集数据，不参与本轮市场裁决。

`gate-runner.mjs` 仍是旧七闸登记器，待 B15 迁移；本轮不用 `gate --pass/--kill` 写裁决，记录位置只按 [entry.md「产出与收尾」](../entry.md#6--收尾)。

**信号源族**：`ads`/`appstore`/`gplay`/`stripe` 四个源中，`appstore` 与 `gplay` 同属一族 `app-charts`（同一个「App 冲榜」观测的两次采样），`ads`、`stripe` 各自独立成族。「多个独立方法论撞到同一方向」只能看跨族命中（`report --cluster` 的 familyCount≥2），不看命中源数：appstore+gplay 同时命中只算 1 族。【实测】目前真实数据里跨族命中是 0 次，「多个信号源汇聚」这类说法已被证伪，同族内多店命中不算交叉验证。

**聚类只做同名/同域名去重，不做模式识别**：用「开发者名」当第二把钥匙抓「同一家公司跨源撞车」已被证伪（代工壳公司挂靠同一账号做不相关 App 太常见，链式传递会误并），已移除；措辞不同的同类需求字符串匹配抓不到，交给人或 LLM 通读 `report --export-jsonl` 导出的紧凑 JSONL（scan 时已自动写一份）。

**工厂识别**（`report --factories`，阈值 `--min-factory-products` 默认 2）：同一开发者账号在当前数据集里挂了 ≥ 阈值个候选，标「疑似工厂」，提醒核实是否同一套模板批量复制到不同垂类（例：Glority 用马甲公司把「拍照识别+估值」复制到 9+ 个垂类，字符串匹配抓不出别名/DBA，仍需人工翻开发者页）。工厂 ≠ 巨头：`--giants` 判单个产品体量大/发行商是知名大厂，`--factories` 判开发者名下挂了多个产品，两套判据、名单、阈值独立。同一模式跨垂类出现可能是多个独立团队，也可能是一家工厂铺货，看开发者账号/公司区分；两类都只作背景，历史案例见 [gates.md §5](../../experiences/selection-gates.md#5--闸门-4护城河)，不能直接判杀。

**信号源覆盖差异（用工厂识别前先确认字段有没有）**：appstore 的 `extra.artist` 每次 scan 都带；gplay 的 `extra.developer` 只有 `--ranking` 模式才带（默认搜索/分类列表模式字段是 `position`），不加 `--ranking` 时 gplay 侧的工厂识别和「跨商店同名匹配」都测不出来；ads 只有 `creatives` 子命令有开发者字段，`advertisers` 子命令本身就是广告主，没有独立开发者
字段；stripe 只有域名，不参与工厂识别。

**巨头过滤只在 `scan` 时生效，`report` 不回溯**：appstore/gplay 默认过滤命中已知巨头名单、或跨商店同名匹配到对面已判巨头的候选（`--no-filter` 关闭）。选词不设来源前筛：`scan` 一律显式加 `--no-filter`，巨头标记只作背景，不让候选在 SEO/GEO 验证前消失。过滤只作用于新落盘的候选，历史候选不会因巨头名单更新而重新过滤，需重新 scan。

`--ads-mode` 必填（仅 `--source ads`）：声明透传的子命令是 `creatives` 还是 `advertisers`；不传会从透传参数自动识别，都没有才报错。ads/appstore/gplay 连续快速查询可能触发 Google 异常流量检测（验证码/限流），脚本进入跨进程冷却（`<out-dir>/block-state.json`），冷却期内拒绝再发请求；看到「🚫 被墙」不要立刻重跑，等冷却结束或换信号源。

### 三问链：候选生成之后，先按顺序问完这三句再决定进不进闸门 0

标题为兼容锚点；三问是观察，不决定候选能否进入验证。背景字段只见 [gates.md](../../experiences/selection-gates.md)，主词出现后直接移交 [entry.md](../entry.md)。

| 观察问题 | 候选记录 | 用途 |
|---|---|---|
| 用户怎样表达任务 | 网页/商店原词、国家/语言、来源与日期 | 提供主词与问法候选，不以未找到表达判杀 |
| 现有玩家怎样收费 | 收费入口、可核验成交或未知 | 经营背景，价格和付费墙不等成交 |
| 现有产品怎样满足任务 | 产品、真实能力、开发者/公司与来源 | 提供竞对线索，不以巨头/工厂出现前筛 |

三张清单字段与采样方法只见 [seo-geo.md](../../seo-geo.md#步骤-3推荐位竞争分析)；这里的来源记录用于补充清单，不能替代自然样本或 Google 卡。

### 脚本

| 信号 | 脚本 | 备注 |
|---|---|---|
| 广告主持续投放（不证明 ROI） | `demand/ads-transparency.mjs` | 零依赖；逆向 RPC，Google 改协议随时可能断；`leading-indicator.mjs scan --source ads` 用时必须显式给 `--ads-mode`（`creatives` 或 `advertisers`）|
| App Store 付费榜/畅销榜 | `demand/appstore-charts.mjs` | 零依赖，官方 RSS，付费证据第二直接；`--lookup` 才带 `ratingCount`（可选评分数巨头判据） |
| Google Play 付费榜/畅销榜 | `demand/gplay-charts.mjs` | 零依赖；要参与工厂识别必须传 `--ranking`（`extra.developer` 只有这个模式才有） |
| Stripe 收银台新上榜域名 | `demand/stripe-referring.mjs` | `--new-only` 使用旧全榜入口（官方无等价，本轮未重验；旧记录不计每日配额），本月新进榜 = "新机会"线索；只认 `top` 子命令的行形状 |
| 新品/流量/收入榜（ProductHunt/Toolify/TAAFT/TrustMRR/Columbus） | `demand/boards.mjs` | producthunt 分支缺 `PRODUCTHUNT_TOKEN` 自动降级浏览器，不算硬失败 |
| Steam/itch/Poki 新游戏（配套工具信号） | `demand/game-newtitles.mjs` | igdb 源缺 `IGDB_CLIENT_ID` 跑不了，换 `--source steam/itch/poki` |
| 别人写好的 SKILL.md/自动化配置（反推被验证过的需求） | `demand/github-skill-search.mjs` | `--mode code/recent` 需要 `GITHUB_TOKEN`；`gh auth token` 可取得，不必单独申请；不取也能用 `--mode repo`（10 次/分） |
| 外包平台真实成交（已经有人花钱雇人做） | `demand/freelance-demand.mjs` | freelancer 子源零依赖，付费证据强度与 stripe-referring 同级 |

---

## 12 · 工具清单与可选加速通道（6 个未配 key 均非必需）

可选 API 通道与免费替代路径：

| Key | 它本来是什么 | 免费替代路径（实测可用） |
|---|---|---|
| `REDDIT_CLIENT_ID` | Reddit 官方 OAuth API 的替代通道 | 不需要配：Reddit 走 `agent-reach` 路由到的 OpenCLI 登录态即可，见 §3 速查表（【实测，2026-09-12】） |
| `SERPER_API_KEY` | 付费 SERP 抓取 API 的替代通道 | `opencli google search "<query>" --lang <lang> --limit 10 -f json`（本项目实战验证过）；也可用 官方 `gefei-keywords` Skill 的 SERP 工具（按实时报价） |
| `GITHUB_TOKEN` | 提高 GitHub API 限流上限的替代通道 | `gh` CLI 已登录即可用；更高限流用 `gh auth token` 取得 |
| `TABAPI_KEY` | 官方数据源的付费替代通道 | 脚本默认 `--provider webcafe` 经官方 gefei CLI，每域名 2 积分（以实时目录为准）；失败保留错误，不能当无数据 |
| `PRODUCTHUNT_TOKEN` | ProductHunt 官方 GraphQL API 的替代通道 | 脚本默认 provider 免费可用，自动降级浏览器路径，数据更全，不算硬失败 |
| `IGDB_CLIENT_ID` | 游戏方向专用官方数据源 | 只影响游戏方向；换 `--source steam/itch/poki` 同样能跑 |

可选通道只补充采集路径；缺凭据时按上表选已有可用路径，仍不可用就记录缺项。表中可用记录不代表实时可用；数据不足的判读只见 [entry.md](../entry.md#4--判读)。

---
