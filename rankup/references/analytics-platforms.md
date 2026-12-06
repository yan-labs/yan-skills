# 数据分析平台接入：GA4 · Clarity · Firebase · Ahrefs

段 4 末到段 5 的子环节，与 [`search-platforms.md`](search-platforms.md) 平行。**各站实际 ID / Measurement ID / data-key 逐站不同，一律记到 `<project>/.rankup/integrations.md`，绝不写回本 Skill。**

## 先看这张顺序表

统计接入必须回读线上 HTML 中的 ID 与真实上报请求；后台资源已创建不等于线上接通。

| 顺序 | 平台 | 批次 | 脚本与验收 |
|---|---|---|---|
| CF WA | Cloudflare Web Analytics（`auto_install` 默认关，代码延迟注入） | 批 A（预览域可接） | `cf-analytics-setup.mjs enable/disable-edge/verify` + GraphQL `count > 0` |
| 0 | GA4 媒体资源 + 延迟注入 | 批 A（预览域可接） | `ga4-setup.mjs create` + 延迟加载器 + `analytics-beacon-check.mjs` + 实时报告 |
| 1 | Microsoft Clarity | 批 A（预览域可接） | `clarity-setup.mjs create` + 埋码 + `*.clarity.ms/collect` |
| 2 | Firebase（仅需 SDK/归口时） | 按需 | `firebase projects:create` / `apps:create web` |
| 3 | Ahrefs 建项目 + 所有权验证 | 批 B（正式域名） | `ahrefs-setup.mjs status/create/verify`（优先 GSC 关联，未连接用 `--dns`） |
| 4 | Ahrefs Web Analytics | 批 B（正式域名） | `ahrefs-setup.mjs enable-wa` + 延迟埋码 + 设置页 Recheck |

**双证人原则**：`clarity-setup.mjs` 与 `ahrefs-setup.mjs` 每步截图落 `.rankup/evidence/<script>-<ts>/`，不宣布「创建成功」，最终以 `create-final` / `enable-wa-final` 截图为准；空结果先看 manifest。

## 0. GA4（批 A，预览域先接）

换域名只需改数据流 URL，无需重建，不要等定稿域名才接。

1. **建资源与数据流**：选 GA4，时区与币种按目标市场填；拿 `G-<Measurement-ID>` 记到 `.rankup/integrations.md`。
2. **延迟注入（硬规则，禁同步加载）**：监听一次性 `pointerdown` / `keydown` / `scroll` 或 6s `setTimeout` 兜底后再插 `gtag.js`（单用 `requestIdleCallback` 会落进 TBT 观测窗）。保留 `function gtag(){dataLayer.push(arguments)}` 中的 `arguments`，别改成箭头函数（否则静默零上报）。若无站内同意门槛且接受边缘注入字节，可选 Cloudflare Zaraz。
3. **验证两条都要过**：线上 HTML 含 `G-` ID（Zaraz 看资源列表），且清 cookie 重载后 GA 实时报告有本次会话。
4. **先改隐私声明再注入**：隐私页点名 GA4，再上线代码。

**脚本**：`scripts/ga4-setup.mjs status|create --domain --name [--country 英国] [--timezone ...]`（`--country 英国` 已自动设 GMT+00:00，不要再传 `--timezone UTC`；遇「正在加载...」卡住同参数重跑即可）。正式域名先建 GSC 再建 GA4，用 `scripts/ga4-gsc-link.mjs list|link --domain <域名>|status` 关联并回读。

## CF WA（批 A，预览域先接）

- **`auto_install` 必须关闭，且停用边缘 ruleset**：边缘自动注入会绕过代码延迟加载，导致首屏阻塞或重复打点。`cf-analytics-setup.mjs enable <domain>` 会自动建站并调用 `disable-edge`（同时停用 `auto_install` 与 ruleset，约 15–30 秒生效）；已有站点跑 `disable-edge <domain>`。手动 `curl` 改已有站点 PUT `/rum/site_info/<site_tag>` 时 body 只传 `{"auto_install": false}`（勿带 `zone_tag`）。
- **单路径 + 严禁手抄 token**：用 `export-id <domain> --json-file <路径>` 写入 `.rankup/analytics-ids.json`，禁止手抄（`site_tag` 与 `site_token` 同为 32 位十六进制，填错 200 但永远 0 数据）。仅在原生配置核实后仍无法消除边缘重复注入时，才按 Cloudflare 官方说明对相关 HTML 追加 `Cache-Control: no-transform` 并验证缓存命中/旁路。
- **验证**：
  ```bash
  node <rankup-skill-dir>/scripts/cf-analytics-setup.mjs verify <domain>   # 核对 API 与线上 HTML 声明，再查 GraphQL count > 0
  node <rankup-skill-dir>/scripts/analytics-beacon-check.mjs <url> --both \
    --navigate-selector '<站内链接 CSS>' --navigate-path '<目标 pathname>' --json
  node <rankup-skill-dir>/scripts/ga4-attribution-probe.mjs --url '<落地页>?utm_source=chatgpt.com'
  ```
  - 正常加载链：`beacon.min.js` → `beacon.min.js/<hash>` 属正常，不算重复；以实际发出 `/cdn-cgi/rum` 成功响应为准。
  - 来源归因：首个 GA4 命中需 `dl` 带 utm、`dr` 为来源页，否则落 direct。
  - RUM 404/失败不凭猜测豁免，对照无扩展隔离环境复核，禁止手造统计请求。

## 1. Microsoft Clarity

免费录屏与热力图（与 GA4 互补）。隐私页必须单独点名会话录制工具。

```bash
node <rankup-skill-dir>/scripts/clarity-setup.mjs status
node <rankup-skill-dir>/scripts/clarity-setup.mjs create --site example.com --name mysite --industry Other
```

埋入标准 async script（替换 `<PROJECT_ID>`）并放进统一延迟/同意加载器；验证时除 `clarity.ms/tag/<id>` 外还看 `*.clarity.ms/collect`（有 tag 无 collect 标 warning，查是否被扩展拦截）。

## 2. Firebase（按需）

仅在需要把 GA4 归口管理或使用 Crashlytics / Remote Config / A/B Testing 时创建：

```bash
firebase login
firebase projects:create --display-name "example" --id example-com
firebase apps:create web "example" --project example-com
firebase apps:sdkconfig web --project example-com
```

## 3. Ahrefs（批 B，正式域名）

先跑 `status` 查域名与工作区冻结项目：**存在冻结项目时禁建新项目**，先清废弃预览域名项目；创建前后按域名回查防向导重复建项。

```bash
node <rankup-skill-dir>/scripts/ahrefs-setup.mjs status
node <rankup-skill-dir>/scripts/ahrefs-setup.mjs create --site example.com --name mysite
node <rankup-skill-dir>/scripts/ahrefs-setup.mjs verify --site example.com [--dns]
node <rankup-skill-dir>/scripts/ahrefs-setup.mjs enable-wa --site example.com [--project-id <id>] [--json-file <路径>]
```

- **所有权验证**：已关联 GSC 则优先 GSC 验证；未连接 Google OAuth 时用 `--dns`（自动读验证令牌并经 Cloudflare API 写 apex TXT，不授权 Google 账号）。
- **Web Analytics 延迟埋码**：用 `requestIdleCallback` / 首次交互 + `setTimeout` 延迟插入 `https://analytics.ahrefs.com/analytics.js` 与 `data-key`（TanStack Start 的 `head().scripts` 不渲染 `data-*`，直接写在 `RootDocument` JSX `<head>` 里）。
- **防错键与验收**：填错同账号别的项目的 `data-key` 全程不报错，必须打开该项目 Web Analytics 设置页逐字核对 `data-key` 并点「Recheck installation」见 `Script installed`。确认项目是否启用 WA 看账号总览，不看下拉切换器（下拉只列已有数据的项目）。

## 接入通用规则：隐私、同意、性能与向导防坑

1. **先改隐私页，再埋点**：先 grep 站内 privacy/terms 是否写过「不追踪」或「上线前更新声明」；会话录制/热图必须单独点名。
2. **保留官方 snippet 契约**：别把 `arguments` 改成箭头函数；验收必须清 cookie 重载，同时确认 cookie 与真实 collect 上报请求，不以「脚本下载了」当接通。
3. **三态幂等同意门槛**：统一加载入口，状态分 `granted` / `denied` / `unset`（仅 `unset` 弹窗），加载函数幂等防双倍打点，页脚常驻撤回入口；同意前不加载天然省首屏字节。
4. **边缘注入也要算首屏账**：不受站内同意条管辖，验证看线上页面资源列表而非仓库 grep。
5. **性能归因**：移动端 Lighthouse 单次方差可达 5–6 分，至少跑 3 次报区间；预览域切正式域属于换基线，须在数字旁注明，无屏蔽前后对照则归因写「未知」。
6. **多步向导防重复建实体**：提交貌似没反应时，重试前先回列表页数一遍数量，防止子步骤失败掩盖主实体已创建；清理重复前必须核对实体 ID，不靠列表排序位置猜。
7. **防记录漂移**：文档写「已改成 X」的当场 grep 全仓脚本默认值（如旧预览域 origin），清掉残留旧值。

每完成一步立刻回写 `.rankup/integrations.md` 打 ✅ 并附证据和日期（`rankup review` 会线上实测复核）。
