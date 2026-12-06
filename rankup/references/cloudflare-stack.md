# Cloudflare-first 全栈架构

默认运行平台与资源选型规范：公开内容页静态优先，Worker 只管 API 与必须动态的页面；资源按当前需求启用并实测，不预建用不上的产品。

## 1. 默认项目脚手架

仅用于确认的空目录或绿地项目（已有网站从当前阶段接入）：

- **用户指定模板**：从指定仓库/目录复制并按模板说明配置，在 journal 记模板来源、版本（SHA/标签）、复制命令与栈；不得替用户默认选模板。
- **未指定模板**：运行精确命令并在 journal 记命令原文：
  ```bash
  pnpm dlx shadcn@latest init --preset b1D0eCA4 --template start --monorepo --rtl --pointer
  ```
- **验收**：核对目录、UI/TS 配置、类型检查与生产构建，确认站点身份无模板占位、建设中为零；禁另起 `create-next-app` / `create-vite`。

## 2. 页面渲染与 API：静态优先，Worker 只管动态

### 2.0 默认静态优先

**公开内容页（首页、列表、内页、法律页、工具落地页、sitemap/robots/llms.txt、OG 图）默认构建期预渲染为静态资产，由 Workers Static Assets 直出，不经过 Worker。**（实测 22 站改静态优先后账号 CPU 降约 71%。）

- 工具交互做客户端岛，用户态/生成/支付/上传走 `/api/*` 由 Worker 处理；`run_worker_first` **只放动态路径**（`/api/*`、`/checkout*`、`/auth*`）。
- 确需 SSR 的例外须写进 `.rankup/PROJECT.md` 并走 §12 边缘缓存；日更内容走「拉数据 → 构建 → 发布」。
- 静态化不能丢 HTTP/SEO 语义（URL 全集、TDK/canonical/hreflang/JSON-LD、301/410/404 一致）；每个 zone 配扫描路径 WAF（`/wp-admin`、`/.env`、`/.git/` 等，排除 `/api/` 与 `/.well-known/`）。
- 验收：确认静态页不进 Worker，并把上线后首干净整点 Worker 请求数与 CPU ms 记入 `.rankup/releases.md`。

### 2.1 Worker 与运行时

- 通过 `@cloudflare/vite-plugin` 串联 Worker 运行时与 bindings，用 `cloudflare:workers` 类型化访问 bindings；本地 Node 通过不等于 Workers 运行时可用。
- 动态/SSR 页面须实测真实路由：状态码与响应头正确、原始 HTML 含服务端内容、水合无报错、错误路径不泄堆栈或密钥。
- **可选 flag `new_module_registry`**：opt-in（非默认），仅在引入较重 CJS/`import.meta.url` 依赖撞旧 registry 墙或冷启动/体积逼近上限时在预览环境试开，不主动改现有项目。

## 3. 按需求选择资源

| 需求 | 默认资源 | 强约束与最小验证 |
|---|---|---|
| 公开内容页 | Workers Static Assets | 预渲染直出、不经 Worker、URL 与 SEO 对账 |
| API / 鉴权 / Webhook / 动态页 | Workers | 测成功与错误/未授权路径、查日志 |
| 关系型事务数据 | D1 | 唯一事务真相；迁移进 git，本地/预览/生产分别核对，破坏性变更分阶段（扩展→迁移→收缩） |
| 文件 / 图片 / 上传 | R2 | 私有对象须验权（不靠难猜 URL），D1 存元数据；实测上传/读取/未授权拒绝/清理策略 |
| 缓存 / 读多写少配置 | KV | **绝不存订单/余额/权限等事务真相**；测命中与变更失效 |
| 异步事件削峰 | Queues | 消息带稳定 ID、消费者幂等、有重试上限与 DLQ；测真实生产到消费 |
| 多步长流程 | Workflows | 外部副作用带幂等键；测步骤失败恢复 |
| 强一致协调 / 序列化写 | Durable Objects | 不替代普通 D1 查询；测真实并发冲突与恢复 |
| 密钥真实值 | Worker Secrets / Secrets Store / CI Secrets | 绝不进 `.rankup/`、源码、Git、测试或日志；`.rankup/secrets.md` 只记元数据 |

## 4. cf CLI、Wrangler 和 bindings 工作流

账号级 API（zone/DNS 等）用 `cf` CLI（先查 `/cf-cli` Skill）；项目构建、bindings 与部署沿用锁定的 Wrangler：

```bash
npm i -g cf
npx skills add $SKILLS_SOURCE --skill cf-cli -g -y
npx skills add cloudflare/skills --skill wrangler -g -y
npx skills add cloudflare/skills --skill workers-best-practices -g -y
```

**Binding 变更顺序**：建/核目标环境资源 → 在对应环境声明 binding → 每次变更后跑 `wrangler types`（不手改生成类型）→ 类型检查与测试 → preview/staging 实测读写（防指错生产）→ 生产低风险验证。

## 5. 环境隔离、域名与 AI 爬虫

- **环境隔离**：开发/preview、staging、production 使用独立 D1/R2/KV/Queue/DO/Secret；低环境不用生产数据（除非脱敏授权）、支付用测试模式；部署前核对目标环境与 SHA、bindings、D1 迁移、secrets 与回滚路径。
- **域名与品牌邮箱**：§8.5 接入域名与 §8.6 Email Routing 全文见 [`cloudflare/domain-email.md`](cloudflare/domain-email.md)；部署（Workers Builds / Git 集成）全文见 [`cloudflare/deploy.md`](cloudflare/deploy.md)。
- **AI 爬虫两层都要放行**（新 zone 常默认拦截，robots.txt 放行仍可能边缘 403）：
  1. `Security → Bots → Bot Protection`：将 `ai_bots_protection`、`ai_training`、`ai_search`、`ai_user` 全部设为 `disabled`（API 关闭并回读）。
  2. `Managed Content Protection`：禁用托管 robots.txt 的 AI 拦截与 `Content-Signal: ai-train=no`。
  最后用 `ai-crawler-access.mjs` 逐 UA 实测，任何层 403 均不通过。

## 8.8 基础安全：主动补齐，按用途取舍

段 5 绑正式域名后主动完成（仅补适用项，不扩成全面审计）：

| 项目 | 默认做法与边界 |
|---|---|
| HTTPS | HTTP/`www` 收敛到规范 HTTPS，保路径与 query，证书有效无循环 |
| 类型与来源 | 补 `X-Content-Type-Options: nosniff`、`Referrer-Policy: strict-origin-when-cross-origin` |
| 嵌入与 CSP | 无外域嵌入需求设 `X-Frame-Options: SAMEORIGIN`，需嵌入用 CSP `frame-ancestors`；新增 CSP 盘点所有域，必要时先 Report-Only |
| HSTS | HTTPS 稳定后先短 `max-age`（如 86400），不默认 `includeSubDomains`/`preload`；回滚须 HTTPS 下发 `max-age=0` |
| API 边界 | 核参数、上传大小、超时、鉴权与 URL 抓取目标范围；限流用服务端持久化额度，不信客户端/单进程内存 |
| AI 爬虫 | **严禁开 Block AI Bots / Bot Fight Mode / WAF 拦 AI 爬虫** |
| 凭据 | 核查最小权限与 2FA（不可读标未核验，不输出秘密、不擅自轮换） |

配置顺序：先备份原配置/规则 ID → 精确改单条或合并规则集（不整表覆盖，`_headers` 只覆盖静态资产不覆盖 Worker 动态响应）→ 生产真实 **GET** 回读首页/内页/资源/API（兼查缓存与拒绝路径）→ 变动、规则 ID 与回滚记入 `.rankup/audit.md` / `infrastructure.md`。

## 8.9 循环消耗与账单熔断红线

**建站当天、上线前、改触发链与现站 review 必查；判据唯一源在 [`checklists.md`](checklists.md)「Cloudflare 循环消耗红线」。不能证明会停止的付费后台链路不得上线。** 无人访问/测试项目照样会产生巨额账单（来源：DO alarm 死循环复盘）。

### 1. 先画触发图，逐边证明有界

从入口到副作用列出谁唤醒谁、写什么、是否回触发上游、扇出上限与终止点（只 grep `while(true)` 不算）：

| 高风险关系 | 必查防护 |
|---|---|
| DO `constructor → setAlarm → alarm → setAlarm` | 构造函数不无条件开 alarm；无待办/终态/熔断不续约；下一次时间晚于当前且满足最小间隔；截止时间、总次数、无进展次数持久化；`finally`/异常不无条件重挂 |
| Queue / Workflow / Cron / DO 互触发 | 新 message ID/实例不重置逻辑任务总次数；退避 + 重试/时长/批次/并发上限，失败进 DLQ 不无限回灌；定时任务按业务键幂等 |
| R2 写入 → 通知 → 消费者再写；日志写回被监听资源 | 输出桶/前缀与监听范围物理隔离 |
| Worker fetch / service binding / webhook 互调 | 禁同域回源重入与 A→B→A 环；跨服务设跳数/深度上限与总超时；webhook 验签+幂等 |
| 前端轮询 / 爬虫无界扇出 | 终态停止 + 退避 + 服务端总量额度；拒绝无界分页与无效路由（登录/Turnstile/单 IP 限流不能替代总量控制） |

DO 保证至少执行一次，**应用重新 `setAlarm()` 会开启下一轮，不能把 `retryCount` 当任务总次数**；`deleteAlarm()` 仅 best-effort，停用必须持久化终态并在唤醒入口第一时间退出。

### 2. 三层止损（不可互相替代）

1. **逻辑终止**：截止时间、跨重启总次数、无进展检测、幂等与扇出上限；所有分支均有明确终态。
2. **运行额度**：任务/项目/账号三级预算（含调用、读写扫描行、存储、日志、AI 与新建 DO 数量）；共享额度在副作用前原子预留，**持久化计数**（不用内存或最终一致 KV 冒充硬限额）；预算检查自身不靠死循环烧钱。无法证明可控则保持自动触发关闭。
3. **独立熔断与告警**：不依赖故障任务本体的紧急停用开关（持久化停机）；自动看短窗口速率/无进展/余量，先切生产者与续约再停消费者；preview/staging 默认关无人值守付费触发；废弃项目清净 Cron/通知/consumer/alarm。

**平台边界**：**Cloudflare 预算告警不是消费硬顶**（按前一天用量次日通知）；CPU 上限只限单次不限总量/DO 时长；Queues `max_retries` 不限新发消息。需严格封顶支出时选用真实硬配额或固定价格方案。

### 3. 验证与事故停机

- **验证**：本地故障注入（空待办、持续失败、重复事件、重启、过期、取消、预算耗尽、跨服务回环）验证次数有界且终态不重排；同时验反例确保**正常任务仍完成**、有限重试可恢复（纯静态无后台触发注明不适用）。再在隔离环境用小额度实测一次真实熔断（绝不在生产造死循环）。
- **事故停机**：先停触发源并持久化停机终态 → 取消已知 DO alarm → 暂停队列交付并停生产者/Cron → 部署入口直接退出版（仅撤路由/删 DNS/只停 consumer 不够）；保留最小脱敏证据，确认增长止住再修根因，记录进 `.rankup/infrastructure.md` 与 `audit.md`。

## 10. 线上验证（Live verification）与已验证部署陷阱

**线上完成门禁（构建绿、上传成功或健康检查 200 均不单独算数）**：Cloudflare 部署 SHA 一致 → 真实域名返回预期 HTML/静态资源 → 关键 API 与所有 bindings 在目标环境实测通过 → 登录/上传/支付回调端到端验证（未授权不真实扣款）→ 监控无阻断错误 → 部署证据与回滚命令写入 `.rankup/releases.md`。

**已验证部署陷阱**：
- Worker 部署下仓库根 `_redirects` 完全不生效（那是 Pages 约定），重定向必须写进 Worker 路由并清理旧 `_redirects` / `functions/`。
- 自定义 Worker 入口必须在 `wrangler.jsonc` 声明 `main`（dev 与 preview 状态码不一致先查它）。
- `pnpm deploy` 是 pnpm 内置命令会吞掉 `package.json` 的 `deploy` 脚本且返回成功，必须写 `pnpm --filter <包> run deploy`。
- 上传成功 ≠ 流量已切，必须请求真实域名核对新版本标识；OAuth wrangler 无清缓存权。
- 静态资产默认可能是 `max-age=0`，在资产目录放 `_headers`：哈希产物设 `max-age=31536000, immutable`，非哈希产物不加 `immutable`，HTML 保持 `max-age=0, must-revalidate`；`cf-cache-status: HIT` 只代表边缘缓存，浏览器缓存看 `Cache-Control`。

## 12. 匿名页面 HTML 边缘缓存（Cache API）

Worker 响应带 `Cache-Control` **不会**自动进边缘缓存，必须动态 SSR 的匿名页须手动读写 `caches.default`：

- **适用**：GET、无 `Cookie`/`Authorization`、非个性化/非搜索页；排除 POST、会话页、后台。
- **规则**：缓存键含 `URL + 归一化 Accept（配合 Vary: Accept）+ BUILD_ID（构建期 git sha）`；默认 `public, max-age=0, s-maxage=600, stale-while-revalidate=86400`；`ctx.waitUntil(cache.put(...))` 异步写；**4xx/5xx 与带 `Set-Cookie` 绝不缓存**；加 `x-edge-cache: HIT|MISS` 作验证证据。
- **验证**：`wrangler dev` 只是内存模拟，必须线上实测连跑两次看 `MISS → HIT` 与 TTFB 下降、跨节点复测、新发版首请求变 `MISS`。Early Hints 依赖可缓存响应，先做本节再配。
