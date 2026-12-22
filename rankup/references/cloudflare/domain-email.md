# Cloudflare · 接入域名与品牌邮箱

> 节号沿用原 [`cloudflare-stack.md`](../cloudflare-stack.md) 的 §8.4–§8.6；文中「§8.5」「§8.6」指这里。

## 8.4 买域名：Spaceship 官方优惠码

买域名默认在 Spaceship。加购物车前对照下表，由用户在购物车里填码并结账（`scripts/spaceship-cart.mjs` 只加购并回读，不结账、不填码）。

| 后缀 | 优惠码 | 首年价（美元） |
|---|---|---|
| .com | COMPROS | 2.70 |
| .com | COM67 | 5.67 |
| .xyz | XYZ52 | 0.75 |
| .net | NET19 | 10.24 |
| .io | IO85 | 14.98 |
| .top | SPSR86 | 0.98 |

来源：群友转述的 Spaceship 官方活动（2026-10-26），未逐码实测、可能限时限量；加购后回读折扣是否生效，不生效按原价并记下。同后缀多个码先试价低的。只对首年有效，续费按原价，选词时把续费价算进去。

## 8.5 接入域名：把 zone 加进 Cloudflare

域名接入在生命周期段 5，不在建站之初：开发与上线前体检都在预览域（`workers.dev` 或预览 URL，`noindex`）完成；等 [`lifecycle/stage-5-launch.md`](../lifecycle/stage-5-launch.md) 段 5 的黑历史裁决通过、域名定稿后，才让 Cloudflare 接管域名（zone onboarding）。`workers.dev` 部署不需要 zone；配了 custom domain / routes 的 `wrangler deploy` 找不到 zone 会失败。

Wrangler 没有任何创建或列出 zone 的子命令（zone 是账号层资源）；`cf` 有 `zones list/create`。已登录 `cf` 时先按 `/cf-cli` 跑只读查询、核对 `cf zones create --help` 与 `cf schema zones create` 再决定是否创建；创建成功只是 pending，必须回读 NS 与激活状态。重复接入优先用 `cf-zone-setup.mjs`（已验证的端到端脚本，含 DNSSEC、重定向与验收步骤），不要因 `cf` 有新命令就跳过它。

### cf 未认证或命令未覆盖时

- 路径 A（优先）：驱动用户本机真实的、已登录的浏览器（沙箱浏览器没有用户会话）：Cloudflare 控制台 → Add a domain → 输入域名 → 选方案 → 读回 nameserver 对交给用户。全程不涉及凭据。
- 路径 B：用户已有 API 凭据、浏览器不可用时用脚本。让用户自己把凭据写进项目根 `.cf-token`（先加入 `.gitignore`）或导出为环境变量，凭据值不经过对话、日志、提交。先跑只读的 `status`：能验证凭据，也能发现 zone 已存在（重复创建的报错不会告诉你「其实已有」）。

```bash
node <rankup-skill-dir>/scripts/cf-zone-setup.mjs status <domain>
node <rankup-skill-dir>/scripts/cf-zone-setup.mjs create <domain>   # 建 zone 并读回 NS
```

### 凭据选型：这里的默认答案是 scoped token

创建 zone 需要 `Zone > Zone > Edit` 且资源范围必须是 All zones（zone 尚不存在，zone-scoped token 建不了，官方明文约束）。永远优先 scoped API Token，不用 Global API Key（后者不能限 scope/资源/IP，等同账号完全控制权）。

两者 HTTP 认证不同，认错的报错极具误导：

| 凭据 | 长度 | header |
|---|---|---|
| API Token | 40 字符 | `Authorization: Bearer <token>` |
| Global API Key | 37 位十六进制 | `X-Auth-Email` + `X-Auth-Key`（必须带账号邮箱） |

把 Global Key 当 Bearer 发，返回 `400 / 6003 Invalid request headers`，看着像请求头写错，真因是凭据类型不匹配。先按长度判别凭据形态再选 header。

### 换 NS 之前必须先关 DNSSEC

新注册域名可能立刻就是 `DNSSEC: signedDelegation`。带着旧 DS 把 NS 指向新服务商，验证型 resolver 会 SERVFAIL，域名整个打不开，症状却像「NS 还没生效」，白等一天。顺序不可颠倒：

1. 注册商后台关闭 DNSSEC；
2. `whois -h <注册局 whois 主机> <domain>` 复查到 `DNSSEC: unsigned` 才继续；
3. 在 Cloudflare 建 zone、取 NS 对；
4. 注册商侧整体替换 NS（删旧的，不是追加，混合 NS 会解析错乱）；
5. 等 zone 变 active；
6. 用 Cloudflare 提供的 DS 重新启用 DNSSEC。

NS 对按 zone 分配，加站点后才知道，不能预知或套用上个项目的值。

Spaceship 注册的域名用官方 API 免去逐站手改 NS：`scripts/spaceship-api.mjs get <domain>` 只读核对；`scripts/spaceship-api.mjs set-ns <domain> <NS1> <NS2>` 整体替换并跳过已一致的配置（先关旧 DNSSEC、确认注册局 DS 已消失再执行）；通用端点 `scripts/spaceship-api.mjs request GET /domains/<domain>`，写入请求的 JSON 从标准输入读，其他路径与参数按 [Spaceship 官方 API](https://docs.spaceship.dev/) 核对。脚本从 macOS 钥匙串读 `rankup.spaceship.api-key` 与 `rankup.spaceship.api-secret`（账户默认当前登录用户名，可用环境变量 `SPACESHIP_KEYCHAIN_ACCOUNT` 覆盖），凭据不进命令参数、项目文件或日志。Spaceship 另有[官方远程 MCP](https://www.spaceship.com/en-GB/knowledgebase/spaceship-mcp/)（`https://mcp.spaceship.com/mcp`，OAuth，含 `domain_set_nameservers`），官方仅验证 Claude 客户端，其他客户端需实连验收。

### 判定域名状态只看注册局 whois

不用本机 `dig` 判断域名是否被占用或 NS 是否已切换：解析器或 VPN 可能返回劫持应答（如落在 `198.18.0.0/15` 基准测试保留段的地址），看似正常记录。每批查询带正对照（确定已注册的域名）与负对照（随机串），否则分不清「查不到」与「查询链路故障」。

### 一个会误判成「Cloudflare 打不开」的现象

用户机器若连不上身份提供商（如 OAuth 跳转域被阻断），Cloudflare 后台「用该身份登录」会失败，表现为控制台整个打不开。分别探测身份提供商与 Cloudflare 的可达性，改用邮箱密码登录通常即可。

### www / http 收敛

控制台「从 WWW 重定向到根」模板只匹配 `https://www.*`，`http://www` 会先被「Always Use HTTPS」接走再撞规则，多一跳。改成按主机名匹配（不含协议）+ `concat` 拼目标 URL，不要靠关闭「Always Use HTTPS」解决；判据与规则写法见 [`seo-box.md`](../seo-box.md)「二 · 重定向链：用 curl 检查跳转路径」。

### 域名绑定到 Workers（全 API，零界面操作）

用户说「域名买完了」并给出域名，即可走完 zone 接入 → Workers 自定义域名绑定 → 环境变量 → 放开索引，只把 NS 交给用户去注册商改。前提：凭据已就绪（`wrangler whoami` 能返回 Account ID），目标 Worker 已通过 Workers Builds 部署（见 [deploy.md](deploy.md) §9.1）。

1. 添加 zone：`POST /zones`，`account.id` 填目标账号，`type: full`。`result.id` 是 zone_id，`result.name_servers` 是唯一要回传用户的东西，`result.original_registrar` 可看注册商（流程不依赖注册商，用户能改 NS 即可）。与 `cf-zone-setup.mjs create <domain>` 等价。
   随即显式关闭 AI 爬虫拦截：先 `GET /zones/{zone_id}/bot_management` 记现值，再用有 Bot Management 编辑权限的凭据 `PUT /zones/{zone_id}/bot_management`，将 `ai_bots_protection`、`ai_training`、`ai_search`、`ai_user` 全设 `disabled` 并回读四字段。正式域名可访问后用 [`ai-crawler-access.mjs`](../../scripts/ai-crawler-access.mjs) 逐 UA 实测，不能只看 robots.txt。【实测 2026-09-28】
2. 绑定 Workers 自定义域名（裸域与 `www` 各一次）：`PUT /accounts/{account_id}/workers/domains`，body `{"hostname": "<domain 或 www.<domain>>", "zone_id": "<zone_id>", "service": "<worker-name>", "environment": "production"}`。证书自动签发（响应带 `cert_id`）。端点是账号级单条 PUT，不是 `/workers/scripts/{name}/domains`（不存在，报 parse error）。
3. 设 `SITE_URL`：不走 Workers `PUT .../settings`（要求 `multipart/form-data`，不收 JSON），改在 `wrangler.jsonc`（通常 `apps/<site>/wrangler.jsonc`）的 `vars` 写 `"SITE_URL": "https://<domain>"`，推送 `main` 由 Workers Builds 重新部署。
4. 把 `result.name_servers` 交给用户，并按上文「换 NS 之前必须先关 DNSSEC」的顺序提醒（先关注册商侧 DNSSEC，再整体替换 NS）。
5. 等 NS 生效：判定方式见上文 whois 一节；或轮询 `GET /zones/<zone_id>` 看 `status` 从 `pending` 到 `active`（几分钟到 24 小时），不在前台空等。
6. NS 生效、正式域名验证通过后立刻放开索引：`wrangler.jsonc` 的 `vars` 加 `"ALLOW_INDEX": "true"`，推送重新部署。不要等 GSC/Bing/IndexNow 接完再放开——那与能否被抓取无关，只会拖长正式域名带 `noindex` 公开的窗口（见 [`lifecycle/stage-5-launch.md`](../lifecycle/stage-5-launch.md) 段 5.4 第 22 条）。
7. 协议/host 收敛到规范 URL：zone 没开 Always Use HTTPS、`www` 没收敛到裸域（或反过来）时，http / http-www / https-www 都能 200，是重复内容、多个 sitemap 出同一批 URL、内链走非规范 host 的共同根因，属 Day-1 项。用：

   ```bash
   node <rankup-skill-dir>/scripts/cf-zone-setup.mjs check-redirects <domain>
   node <rankup-skill-dir>/scripts/cf-zone-setup.mjs apply-redirects <domain> --to apex
   ```

   `--to apex` 把 `www.<domain>` 收敛到裸域，`--to www` 反之，二选一必填、无默认值。已验证的坑（2026-09-13）：`target_url` 的 `expression` 不支持 `if()`（wirefilter 报 `unknown identifier`），保留查询串交给同级 `preserve_query_string`；不要套控制台自带的「从 WWW 重定向到根」模板，规则按 `http.host`（不含协议）匹配才能一跳到位。

全流程 2026-09-11 在两个域名上实测通过（API 完成，零界面操作）。

## 8.6 品牌邮箱：Cloudflare Email Routing

域名在 Cloudflare 后，用 Email Routing 加官方邮箱 `hello@<domain>`，零成本转发到个人邮箱。地址只有这一个约定，不用 `contact@` / `admin@` / `info@`；完整操作与注意事项见 [`lifecycle/stage-5-launch.md`](../lifecycle/stage-5-launch.md) 段 5 批 B 第 26 条。先用 `wrangler --version` 和 `wrangler email routing --help` 核验本机支持的命令：支持用 CLI，不支持直接用官方 API，不要求打开控制台。

```bash
wrangler email routing settings <domain>          # 查看状态
wrangler email routing enable <domain>            # 启用（自动配 MX/SPF/DKIM）
wrangler email routing addresses list             # 已验证的目标地址
wrangler email routing addresses create <email>   # 注册目标（首次需点确认链接）
wrangler email routing rules create <domain> \
  --match-type literal --match-field to \
  --match-value "hello@<domain>" \
  --action-type forward --action-value "<email>"
wrangler email routing rules list <domain>
wrangler email routing dns get <domain>
```

API 路径（基址 `https://api.cloudflare.com/client/v4`；按操作核验 Email Routing 或 DNS 编辑权限；凭据只从环境变量或安全存储读入进程内的认证头，不打印、不进报告或命令实参）：

| 操作 | 路径 |
|---|---|
| 启用（先核验 DNS 与现有收件配置不冲突） | `POST /zones/{zone_id}/email/routing/enable` |
| 查看状态 | `GET /zones/{zone_id}/email/routing` |
| 列出转发规则 | `GET /zones/{zone_id}/email/routing/rules` |

实测陷阱：Dashboard 的「启用/禁用」开关有时点击无响应（显示「已禁用」但 DNS 和规则都在），此时 API `POST .../enable` 立刻把 `enabled` 翻成 `true`、`status` 变 `ready`，别反复点。【实测 2026-09-03】
冲突风险：`enable` 会写 Cloudflare 自己的 MX。域名已有 MX（Google Workspace / Zoho 等）时，先确认不会抢走现有收件。

Routing 负责收件转发；发信用下面的 Cloudflare Email Sending，验证码、改密、完成通知、回复来信都走它，不接 Resend 等第三方发信服务（2026-10-08 起）。

### 发信：Cloudflare Email Sending（2026-10-08 实测）
- 2026-11-27 核对：Email Sending（beta）自 11 月 24 日起 Workers Free 可用，限账户已验证的目的地址（不计入月额度或每日限额）；任意收件人需 Workers Paid，账户每月含 3000 封，超出 $0.35/千封。内部通知、开发测试可免费；面向用户的验证码和任意客户回信不能假设免费。域名须用 Cloudflare DNS。每封最多 50 个收件人、25 MiB，账户目的地址最多 200 个。[官方更新](https://developers.cloudflare.com/changelog/post/2026-11-24-email-sending-workers-free/) · [价格](https://developers.cloudflare.com/email-service/platform/pricing/) · [限制](https://developers.cloudflare.com/email-service/platform/limits/)
- 开通（一条 API）：`POST /zones/<zone>/email/sending/subdomains`，body `{"name":"<域名或子域名>"}`。自动加 `cf-bounce.<name>` 的 MX、SPF、DKIM，以及缺失时的 `_dmarc`（`p=reject`），不改原有记录。站点验证码用 `login@mail.<域名>` 就开 `mail.<域名>`；人工回信用 `hello@<域名>` 就开根域。先拍 DNS 快照，开通后回读新增记录；保留根域收信 MX 和规则，先确认已有发信服务不受默认 DMARC 拒收策略影响。Dashboard 路径：Compute → Email Service → Email Sending → Onboard Domain。[域名配置](https://developers.cloudflare.com/email-service/configuration/domains/) · [开通 API](https://developers.cloudflare.com/api/resources/email_sending/subresources/subdomains/methods/create/)
- 新开通域名约 1 分钟后才能发，之前返回 `sending_disabled`（code 10203），不是权限问题，等一下重试。
- 站点代码：wrangler 加 `"send_email": [{ "name": "EMAIL" }]`，`env.EMAIL.send({ from: {email,name}, to, subject, text, html, replyTo })`，不需要 secret；无幂等键，重复发送靠自己的发码/通知表去重。模板见 saas-template。
- 脚本/人工发信（REST）：`POST /accounts/<account>/email/sending/send`，字段 `to, from(字符串或{address,name}), reply_to, subject, text, html`；返回 `delivered/queued/permanent_bounces`，`queued` 不等于已送达，要回读。[REST](https://developers.cloudflare.com/email-service/api/send-emails/rest-api/) · [Worker](https://developers.cloudflare.com/email-service/api/send-emails/)
- SMTP：smtp.mx.cloudflare.net:465（TLS），用户名 `api_token`，密码用有 Email Sending: Edit 权限的 API token。[SMTP](https://developers.cloudflare.com/email-service/api/send-emails/smtp/)
- 2026-11-27 实测：开通 API HTTP 200，sending enabled=true，新增 bounce MX/SPF、DKIM、DMARC，原根域 MX 与转发规则不变；向账户已验证 Gmail 发信 REST HTTP 200、success=true、queued。
- 回信流程（读者/来信回复）：Gmail 读来信并核实事实 → 做完网站改动并上线、回读页面 → 用官方 `hello@<域名>` 经 REST 发感谢信（`reply_to` 设 hello@，回信经 Routing 回收件箱）→ 公开署名、转载先问对方同意，未获同意一律匿名。不用个人 Gmail 回（易被过滤、不是官方身份）。
- 上线验收：真实触发一次验证码并在收件箱回读；有 Turnstile 的入口需真人在浏览器登录一次；确认可用后再删旧的 `RESEND_API_KEY` secret，在项目 `.rankup/integrations.md` 记发信域名与验收时间。

### 邮件防冒充：与收信一起验收

新建或绑定域名、接入 `hello@`、上线验收及现站 `rankup review` 时，主动核查 SPF、DKIM、DMARC 并补齐可确认的缺口；收信成功不能代替防冒充验收。先读现有 DNS、代码与发送服务配置，区分只收信、实际外发、用途未知，并核对独立发信子域及其 DMARC 策略。

- 只收信须有证据或用户确认：核对没有会受父域策略影响的发信子域后，可在 `_dmarc.<domain>` 加 TXT：`v=DMARC1; p=reject; sp=reject; adkim=r; aspf=r`。已有独立发信子域先验证其认证与策略，不能直接套 `sp=reject`。保留 Routing 所需 MX / SPF / DKIM，不为套「不发信」模板改坏转发。
- 有外发：盘点验证码、通知、营销、人工回复等实际发送服务；逐个验证 SPF / DKIM 及与可见 From 的 DMARC 对齐，再启用 `quarantine` / `reject`。`p=none` 只是观察，不能标已防护；只收信无需虚构外发 DKIM 测试。
- 用途未知：继续只读核验与其他工作，仅阻塞拒收/隔离策略变更，不得默认为只收信。

通用 DNS TXT 用 [DNS Records API](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/create/)；先读后写，不建重复 DMARC、不覆盖其他 TXT、不降级现有策略：

| 操作 | 路径 |
|---|---|
| 查询 | `GET /zones/{zone_id}/dns_records?type=TXT&name=_dmarc.<domain>` |
| 仅缺失时新增 | `POST /zones/{zone_id}/dns_records`，`type: "TXT"`、`name: "_dmarc.<domain>"`、已确定的 `content`、`ttl: 1` |
| 已存在且确需调整 | `PATCH /zones/{zone_id}/dns_records/{dns_record_id}`，用查询所得 ID，只改需要的字段 |

写入后 API 回读，并查权威 DNS 与公共递归 DNS，确认唯一有效 DMARC 且内容一致；DNS 未生效只能记待验证。在项目 `.rankup/integrations.md` 记用途依据、变更前后、记录 ID、验证时间与回滚方法（恢复旧值；新增则删该 ID），不存凭据。收信测试与实际外发邮件头的认证测试分开记录；无外发时后者标不适用，不主动发未经授权的测试邮件。策略含义见 [Cloudflare 邮件安全记录](https://developers.cloudflare.com/dmarc-management/security-records/)。
