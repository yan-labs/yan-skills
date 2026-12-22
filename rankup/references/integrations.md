# Rankup 集成与专项 Skill 路由

Rankup 识别需求、选专项能力、保持项目记录；专项 Skill 负责各自领域的操作细节。只装当前任务需要的依赖，执行前确认授权范围。AI 生成供应商 Kie 的接入、能力与脚本见 [Kie 分支](integrations/kie.md)。

## 已验证的 Skills CLI 命令

`add`、`update`、`--skill`、`-g`、`-y`、`--all` 语法已对当前 Skills CLI 帮助与仓库清单核对：

```bash
# 安装或刷新 yan-skills 仓库中的全部 Skill
npx skills add $SKILLS_SOURCE -g --all

# 更新全局安装的 rankup
npx skills update rankup -g -y

# 外链执行、外链分析，以及登录态后台批量取数（已合并为一个 Skill）
npx skills add $SKILLS_SOURCE --skill backlink -g -y

# 搜索尚未覆盖的专项能力
npx skills add vercel-labs/skills --skill find-skills -g -y
```

示例用全局范围；项目级安装遵循 CLI 帮助所示的项目范围选项，并在项目内记录实际范围。安装依赖不代表用户授权修改外部账户。

## 路由表

只管基础设施、支付与外链类 Skill；内容、SEO、调研类兄弟 Skill 接与不接的唯一源在 [`skill-ecosystem.md`](skill-ecosystem.md)。

| 需求 | 使用的 Skill | 使用时机 | 写回 `.rankup/` |
|---|---|---|---|
| Cloudflare 登录、资源查询、bindings、D1 migrations、R2、Worker Secrets、日志 tail、发布与回滚 | `cf-cli`（现有项目照常用 `wrangler`，流程见 [`cloudflare-stack.md`](cloudflare-stack.md)） | 任何 Cloudflare 控制面或 CLI 操作 | `infrastructure.md`、`secrets.md` 元数据、`releases.md`、日志 |
| 支付、订阅、Checkout、Billing、Webhook 或 Stripe 数据模型 | 本文「Stripe 路由」+ [`monetization.md`](monetization.md) 一 | 仅当支付或计费明确进入任务范围 | `integrations.md`、`secrets.md` 元数据、`releases.md` |
| PayPal Checkout / Subscriptions、与 Stripe 并存的对账 | 本文「PayPal 路由」+ [`monetization.md`](monetization.md) 二 | Stripe 主通道接通之后，作为关户备份 | `integrations.md`、`secrets.md` 元数据 |
| 趋势方向、关键词热度、区域或时间变化证据 | [`trends.md`](trends.md) 加 `scripts/gt.py` | 机会调研、内容选题、关键词复核 | `keywords.md`、`baseline.md`、实验 |
| 外链盘点、质量评估、差距和风险 | `backlink`（`references/link-quality-rubric.md`） | 任何外链执行之前，以及周期性复查 | `audit.md`、`baseline.md`、计划 |
| 已批准的外链获取、提交和结果验证 | `backlink` | 分析完成、目标和风险经用户确认后 | `plan.md`、日志、实验 |
| 现有列表没有覆盖的明确能力 | `find-skills` | 先描述能力缺口再搜索 | `decisions.md`、`integrations.md` |

## Google OAuth 2.0 Web Client（登录用，非 GA4/GSC）

网站要接「使用 Google 登录」时，用 `<rankup-skill-dir>/scripts/google-oauth-client.mjs` 配 consent screen 和 Web OAuth client 表单；用户手点「创建」后，同一 OpenCLI 会话读取成功弹窗，再写入目标 Worker 的 Wrangler secrets。没有 gcloud/API 能建这类标准 Web client（`gcloud iam oauth-clients` 属 Workforce Identity，`gcloud iap oauth-clients` 锁在 IAP 资源上），只能驱动 Console UI，依据见脚本文件头「研究结论」。

```bash
# dry-run（默认）：只打印计划
node <rankup-skill-dir>/scripts/google-oauth-client.mjs \
  --project my-app --name "My App" \
  --origins https://example.workers.dev,https://example.com,https://www.example.com,http://localhost:3000 \
  --redirect-path /api/auth/google/callback \
  --publish --stop-before-create

# 第一步：填好表单后停下，保留标签页；--project new:<名字> 可新建项目
node <rankup-skill-dir>/scripts/google-oauth-client.mjs \
  --project my-app --name "My App" \
  --origins https://example.com --session oauth-my-app \
  --stop-before-create --commit

# 用户在浏览器手点「创建」，成功弹窗保持打开，再执行第二步
node <rankup-skill-dir>/scripts/google-oauth-client.mjs \
  --capture --session oauth-my-app --worker-dir /path/to/apps/web --commit
# 同时写本地 .dev.vars：第二步加 --write-dev-vars
```

第一步幂等（consent screen 已配置、已发布、client 已存在时各自跳过，可原样重跑）。失败时脚本保留标签页并打印页面文字，查完用 `opencli browser <会话名> close` 关。「已获授权的网域」自动折算成可注册域（`www.example.com` → `example.com`，`my-app.<account>.workers.dev` → `<account>.workers.dev`），Console 仍拒绝的会被删除并跳过。Console 界面语言需为简体中文。Console 的坑（顶栏搜索框被当表单控件、域名须是顶级专用域名、创建页偶发「加载失败」需点「重试」）见脚本头注释。

自动点击「创建 OAuth 客户端」实测连续 7 次被拒，用户手点一次即成功（2026-09-29），所以脚本不点这个按钮；第二步只读仍打开的成功弹窗，凭据经 stdin 交给 `wrangler secret put`，不打印。

## Cloudflare 路由

涉及 Cloudflare 时先读项目 `.rankup/infrastructure.md` 和 `.rankup/secrets.md` 元数据，再调用 Wrangler：先查身份、目标环境与现有资源/bindings 再决定创建或修改；D1 schema 变更必须有 migration、目标环境和回滚/恢复说明；binding 变化后重新生成类型；部署后验证真实 SSR HTML、API、bindings、上传、认证和适用的回调；非敏感资源标识、验证结果、回滚点写回项目记忆，凭据不进记录或输出。

## Stripe 路由

只有产品范围明确包含支付或计费才接 Stripe。执行前确认：测试还是生产模式；一次性、订阅或其他计费模型；产品、价格、税务、退款和取消规则；服务端创建流程、客户端边界和 Webhook 幂等策略；Cloudflare 环境中的密钥存储位置与绑定名称；成功、失败、重试和退款的验证标准。

真实凭据和 Webhook 签名材料绝不写入 `.rankup/`，项目记忆只记非敏感对象标识、环境、集成状态、验证证据和密钥元数据。测试模式切到生产模式视为独立发布，重新核对资源、回调地址、监控和回滚方案。

## PayPal 路由

PayPal 没有专项 Skill；接入路径、确认项与「同一订单只走一条通道」等并存规则在 [`monetization.md`](monetization.md) 二。一句话：Stripe 主通道跑通后再接，一次性付费走 Checkout（Orders API），续费走 Subscriptions API，webhook 必须验签。

执行前确认（同 Stripe 纪律）：
- 沙箱还是生产：两套 App、两套凭据、两个 webhook 地址，切换视为独立发布；
- 一次性还是订阅：Orders 与 Subscriptions 是两套 API，Plan 建了就改不了价；
- 回跳与 webhook 地址在预览域和正式域各是什么，段 5 域名定稿后要换一遍；
- Client ID 可以进页面，Secret 与 Webhook ID 走 Worker Secrets；
- 验收：沙箱一次成功、一次失败、一次退款，三条 webhook 都落到处理器并写回订单状态。

## 三方库与现成服务优先

开发任何功能前按此顺序查，能接就不自写：

1. Cloudflare 原生能力：Email Routing、Web Analytics、Zaraz、Turnstile、Images、R2 预签名 URL、Queues、Cron Triggers（先看 [`cloudflare-stack.md`](cloudflare-stack.md)）。
2. 现成 SaaS：支付（Stripe / PayPal）、分析（GA4 / Clarity）、邮件发送（统一用 Cloudflare Email Sending，见 [cloudflare/domain-email.md](cloudflare/domain-email.md)）、错误上报、搜索、评论；免费档通常覆盖新站前几个月。
3. npm 成熟库：看周下载量、最近发布日期、open issue 里有无「维护者失联」迹象，三项有一项不对就换。
4. 自写：只剩这一步才写，且先 `grep` 仓库与跨项目资产登记表确认别的项目没写过。

自写的轮子没人维护，半年后会在某次依赖升级或平台改动时坏掉，现成服务坏了有人修。同一道理在数据侧是「有 HTTP 就走 HTTP，没才用 MCP」「动手抓之前先找官方 API」。

两个例外，必须写进 `.rankup/decisions.md`：三方服务把核心数据（用户表、订单表）握在手里且导不出来，自持；三方库为一个小功能拖进整套运行时（几百 KB 的日期库只为格式化日期），手写十行。

## 趋势、SEO 与外链路由

- 用 [`trends.md`](trends.md) 补充证据，但单一趋势曲线不当作需求或排名结论。
- 先用 `backlink` 的分析参考（`link-quality-rubric.md`、`analysis-templates.md`）建立现状、质量、差距和风险证据；目标获批后才用 `backlink` 执行获取或提交，完成后验证链接存在、属性符合预期、页面可访问。
- 关键词、外链和结果证据分别写入对应项目文件，不把一次观察提升为通用规律。

### 抓完竞品反链，必须回流到 `backlink` 的平台登记表

任何项目抓完一批竞品反链，都要把产物并进 `backlink` Skill 的跨项目登记表（`data/paid-platforms.json`，用它的 `scripts/paid-platform-registry.mjs merge`，必须带 `--exclude-subject <本项目域名>`）。一次调研只有几十个域名的样本，判断不了某投放平台是常用还是偶发；并进同一张表，「被多少独立观察对象用过」才有分量。登记表在 `backlink`，rankup 只负责记得去喂它。

### 判断「竞品是怎么起量的」，先看引用域集中度

新站几个月内起量时，把反链按首次发现升序拉出来，看最早几百条分布在多少个引用域。集中在两三个域上的基本是买的，查这些域的定价页往往一眼确认。两条容易读反的推论：

- 链接条数不等于投放次数：一次收录常按界面语言各渲染一页，还可能横跨同一运营方的多个域名，「单日一百多条」通常是投了一次 × 一堆 locale。估对方花费按投放次数算。
- 反过来是挑渠道的依据：带 i18n 的平台把一次成功放大几十倍，同等条件下优先（免费渠道同样成立）。

判定与定价证据在 `backlink` 的 [`paid-platforms.md`](../../backlink/references/paid-platforms.md)。记录不等于推荐：买不买是站主的决定，不得自行购买，也不得把按条数售卖的链接包说成「目录提交」。

## 能力发现

现有路由覆盖不了明确任务时：用 `find-skills` 按能力而不是模糊产品名搜索；优先官方提供方或可信维护者，检查描述、依赖、更新活跃度和权限范围；安装前说明为什么需要、会触达什么系统、有何替代；选择、版本/来源、适用范围和风险记入 `.rankup/integrations.md` 或 `decisions.md`；新依赖仍受密钥、验证和授权边界约束。

## 登录态后台批量取数 · 网页版 AI Chatbot 取答

全文（去重键、分页、每页上限、HTTP 优先、令牌边界、后台标签假死、滚动上限、单采集循环、复制按钮取全文、会话找回）见 [`integrations/browser-data.md`](integrations/browser-data.md)。浏览器驱动机制归 `opencli` Skill。

## 分析与搜索平台接入

上线后接分析与搜索平台的通用规则：隐私声明顺序、第三方 snippet、同意门槛、边缘注入、性能归因、向导重试与记录漂移见 [`analytics-platforms.md`](analytics-platforms.md)「接入通用规则」；所有权验证与验证文件内容见 [`search-platforms.md`](search-platforms.md)「3–6. 站长工具的所有权验证」，增量提交与内容日期见同文「无状态 lastmod 窗口与页面日期」，抓取指令、robots meta、根目录文件与 `og:image:alt` 见同文「8. 根目录文件与抓取指令补充」。

## 权限边界

安装或更新 Skill 不授权：修改外部账户、计费设置或成员权限；购买产品、域名、套餐或付费服务；删除生产资源、数据、域名、支付对象或历史记录；超出请求范围部署、迁移或切换生产流量；获取、复制、打印或持久化真实密钥；执行外链购买、批量提交或其他未批准的对外操作。

读取状态和准备本地配置可作为正常诊断或实施步骤；涉及上述外部变更必须有用户请求覆盖的明确授权，并在执行后写回可验证结果。

## 授权与宽限期

- 永久授权套用为订阅设计的宽限期计算，会把「没有期限」悄悄变成「从现在起算」：`graceBase = periodEnd ?? trialEnd ?? now` 对订阅正确，对永久授权在两者都为空时回落到 `now`，买断用户离线若干小时后被判过期。永久授权必须走独立分支，不进入任何以到期时间为基准的计算；写回落链时逐个问「候选值为空时语义还成立吗」。
- 服务端修完必须在客户端做同一条兜底：被卡住的机器恰恰是离线的那台，永远拉不到修好的服务端响应，只读本地旧缓存。
