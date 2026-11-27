# 数据分析平台接入：GA4 · Clarity · Firebase · Ahrefs

## 目录

- [先看这张顺序表](#先看这张顺序表)
- [0. GA4（域名无关，可在预览域先接）](#0-ga4域名无关可在预览域先接)
- [CF WA（Cloudflare Web Analytics，域名无关，可在预览域先接）](#cf-wacloudflare-web-analytics域名无关可在预览域先接)
- [1. Microsoft Clarity](#1-microsoft-clarity)
- [2. Firebase](#2-firebase)
- [3. Ahrefs](#3-ahrefs)
- [各站的实际取值放哪里（不要写回本文档）](#各站的实际取值放哪里不要写回本文档)
- [新站接入清单](#新站接入清单)
- [接入通用规则：分析与同意](#接入通用规则分析与同意)

段 4 末到段 5 的子环节。与 [`search-platforms.md`](search-platforms.md) 平行：
搜索平台管「搜索引擎怎么看你」，分析平台管「用户怎么用你、外链怎么指向你」。
同样是**每建一个站都要原样做一遍**，本文档记录操作步骤和自动化脚本。

## 先看这张顺序表

统计接入先回读线上 HTML 中对应 ID / beacon；后台资源已创建不能代替线上接入证据。

| 顺序 | 做什么 | 依赖 | 自动化程度 |
|---|---|---|---|
| CF WA | **Cloudflare Web Analytics 启用，`auto_install` 默认关**，由代码延迟注入 | 站点已在 Cloudflare 代理 | 半自动（`cf-analytics-setup.mjs enable` → GraphQL 验证 `count > 0`） |
| 0 | **GA4 建媒体资源 + 拿 Measurement ID + 注入** | Google 账号 | 半自动（`ga4-setup.mjs create --domain --name` → 延迟加载器注入 → `analytics-beacon-check.mjs`） |
| 1 | **Microsoft Clarity 创建项目 + 埋追踪代码** | 微软账号 | 半自动（`clarity-setup.mjs create` 拿 ID → 手动把代码写进 `<head>`） |
| 2 | **Firebase 创建项目 + 添加 Web 应用** | Google 账号 | 半自动（`firebase` CLI 或控制台 UI → 手动把 config 写进代码） |
| 3 | **Ahrefs 创建项目 + 所有权验证** | Ahrefs 账号 | 半自动（`ahrefs-setup.mjs create` → `verify` 通过 GSC 自动验证） |
| 4 | **Ahrefs Web Analytics 启用 + 埋追踪脚本** | 步骤 3 完成 | 半自动（`ahrefs-setup.mjs enable-wa` 拿 data-key → 手动把脚本写进 `<head>`） |

**脚本采集留证，判读归 AI（2026-08-30 双证人化，截图链路已实盘验证）**：
`clarity-setup.mjs` 与 `ahrefs-setup.mjs` 的向导每一步都截图落
`.rankup/evidence/<script>-<ts>/`，失败退出前现场（截图+页面文本+manifest 的
stopReason）必已落盘。它们**不再宣布「✅ 创建成功」**：create 只报告「流程走完、
从 URL/页面提取到 ID/data-key」这些事实——URL 命中 ≠ 创建成功，最终以
create-final / enable-wa-final 那张截图为准。空结果或报错先看 manifest，
不要读成「项目不存在」。

## 0. GA4（域名无关，可在预览域先接）

### 它属于哪一批

段 5 的接入分两批：**批 A 域名无关**（GA4、Clarity、Cloudflare Web Analytics）在预览域（noindex）
就接好并验证；批 B 域名相关（GSC、Bing、IndexNow、Ahrefs 站长版）等域名定稿后再做。
GA4 在批 A：媒体资源的数据流 URL 只是展示用途，换域名不用重建，改一下数据流的网址即可。
所以**不要等域名定稿才接 GA4**，那会让上线当天少一份基线。

### 接入步骤

1. **建媒体资源**：GA 控制台 → 管理 → 创建媒体资源（选 GA4，不是旧版 UA），时区与币种按目标市场填，
   不按你所在地填——报表的「昨天」按这个时区切。
2. **建网站数据流**：填当前可访问的 URL（预览域也可以），拿到 **Measurement ID**（形如 `G-<Measurement-ID>`）。
   这是公开值，会出现在页面 HTML 里，不是秘密；但**逐站不同，记到 `<project>/.rankup/integrations.md`**。
3. **注入**（gtag 或 Zaraz 二选一）：
   - **gtag 一律延迟到首次交互或 6s 兜底再加载，禁止同步注入**：监听一次性的
     `pointerdown`/`keydown`/`scroll` 触发注入，同时挂一个 6s 的 `setTimeout` 兜底，
     两者谁先到就插入 `gtag.js`。**单用 `requestIdleCallback` 不够**——空闲回调仍会落在
     TBT 的观测窗内，实测会被计入。GA4 采集的是会话级数据，晚几秒加载不丢任何数据，
     LCP 完全不受影响。snippet 里
     `function gtag(){dataLayer.push(arguments)}` 那个 `arguments` 是契约，别改写成箭头函数
     （同文件「第三方 snippet 里写法很旧的地方，往往是契约」）。
     **「GA 脚本拖 LCP」不是推迟接入 GA4 的理由——延迟加载就完了，以后不要再因为这个
     把 GA4 标 ❌。**【实测 2026-09-03；首次交互/6s 兜底替代单用 `requestIdleCallback`，2026-09-12】
   - **Cloudflare Zaraz**：站点已在 Cloudflare 上时，Zaraz → 添加工具 → Google Analytics 4 → 填 Measurement ID。
     仓库零代码，埋点由边缘注入；代价是不受你的同意门槛管辖、字节要照记
     （同文件「边缘注入型的分析」）。同意门槛做在站内的选 gtag，站内没有同意条的选 Zaraz。
4. **验证，两条都要**：
   - 线上 HTML 里 `curl -s <url> | grep -o 'G-[A-Z0-9]\{6,\}'` 得到你的 ID（Zaraz 注入的看资源列表，不看仓库产物）；
   - GA 实时报告里看到**这一次访问的会话**——清 cookie 重载、点同意、等几秒，实时用户数从 0 变 1。
   脚本加载了不算接通，实时报告有会话才算（同文件「不要用脚本加载了吗当接通的判据」）。
5. **回写**：Measurement ID、注入方式、验证日期写进 `<project>/.rankup/integrations.md`，
   并在隐私页点名 GA4——先改隐私声明再注入，顺序不能反。

### 与 Firebase 的关系

Firebase 项目可以关联这个 GA4 媒体资源（下一节），但纯 Web 站不需要为了 GA4 先建 Firebase；
先接 GA4，Firebase 只在要用它的 SDK 功能时再建。

### 脚本

`scripts/ga4-setup.mjs`：`status` / `create --domain --name [--country 冰岛|巴西] [--timezone UTC]`。
`--timezone-country` 仍可用，是 `--country` 的别名。 **2026-10-03 实测：`--country 英国` 会自动把时区设成 `(GMT+00:00) GMT+00:00`（等同 UTC），此时不要再传 `--timezone UTC`（列表里没有这个文字会报「找不到: 时区选项」）；GA 后台偶发「正在加载...」卡住，同参数重跑一次即可。**时区列表没有 UTC 时用 `--country` /
`--timezone` 显式指定界面文字（例如 `--country 英国 --timezone UTC` 或 `--timezone GMT+00:00`）。
专用 OpenCLI 窗口（`--window-slot ga4-setup`）。hash URL `open` 常报 Navigation rejected，
脚本改开 `/analytics/web/` 再点「管理」。`waitPageReady` 等目标元素出现或网络空闲，
不以「正在加载...」为就绪；过滤框同样带超时重试，避免卡在 GA 后台加载页。
`status` 按 Measurement ID 定位资源，不能只按资源名查找。已有同域名媒体资源则复用。create 不宣布成功——以截图 + 页面 Measurement ID 为准。
正式域名先建 GSC 网域资源，再建 GA4 媒体资源；用 `scripts/ga4-gsc-link.mjs list [--json]` 查看资源，`link --domain <域名>` 或 `link --all [--exclude a.com,b.com]` 关联，并用 `status --domain <域名>` 回读。

## CF WA（Cloudflare Web Analytics，域名无关，可在预览域先接）

### auto_install 默认必须关闭

**【实测，多站复现】Cloudflare Web Analytics 的 `auto_install`（RUM 自动安装）会在边缘给
符合注入条件的 HTML 响应注入 beacon，绕过代码里的延迟加载逻辑**——beacon 请求
（`/cdn-cgi/rum`）因此成为页面最长的关键请求链之一，与「第三方分析脚本一律延迟到首次
交互或 6s 兜底再加载」这条硬规则直接冲突：代码侧的延迟加载做得再干净，边缘还是会在
HTML 响应经过时把 beacon 塞进去，等于白做。

判据：**接入 CF WA 时一律关闭 `auto_install`**，只由代码在首次交互或 6s 兜底后注入
beacon snippet（写法同 GA4 的 gtag 那条规则）。`cf-analytics-setup.mjs` 的
`enable` 子命令默认即以 `auto_install: false` 创建站点记录；`status` 子命令对已存在
且 `auto_install` 为 `true` 的站点会打印告警，提示改回手动延迟注入。

**【实测 2026-10-03】只设 `auto_install=false` 并不阻止边缘注入。** zone 关联的 site_info 自带一条 ruleset
（host `*`、paths `*`），`ruleset.enabled=true` 时边缘照样往每个 HTML 响应塞 `beacon.min.js/v<hash>` +
`data-cf-beacon`；新站刚 `enable` 一分钟内线上首页就有了，账号内多个 zone 站点也处于「边缘 1 份 +
手嵌 1 份」并存状态。**`cf-analytics-setup.mjs enable` 现在会在创建后自动调用 `disable-edge`**
（PUT site_info `{"auto_install":false,"enabled":false}`，ruleset 停用、规则暂停，约 15–30 秒后线上 HTML
不再有注入，脚本轮询回读确认）；已有站点手动跑 `disable-edge <domain>`。只暂停规则（rum/v2 的 rule
`is_paused`）不够，必须同时停 ruleset。手嵌 beacon 只依赖 site_token，不依赖 ruleset。`export-id <domain> --json-file <路径>`
把 site_token 经 API 通道写进 `.rankup/analytics-ids.json` 的 `cfWebAnalyticsToken`，终端不打印。

### 接入步骤

```bash
node <rankup-skill-dir>/scripts/cf-analytics-setup.mjs status <domain>   # 查是否已启用、auto_install 当前值
node <rankup-skill-dir>/scripts/cf-analytics-setup.mjs enable <domain>   # 启用，auto_install 默认 false
node <rankup-skill-dir>/scripts/cf-analytics-setup.mjs verify <domain>   # 只读三件套核验，见下
```

拿到 `site_token` 后，把 CF WA 的 beacon snippet 按 GA4 同款延迟策略手动写进
`<head>`（监听一次性的首次交互事件，同时挂 6s 兜底，谁先到就插入）。

### 规范：两条注入路径不得并存

**`auto_install=false` + 手嵌 beacon 放进站点统一的延迟加载器 + token 只从
API 或页面 DOM 取，不手抄、不并存两条注入路径。** 接入后还要分别核对 API 配置与实际 HTML/DOM：

- `auto_install=false` 是期望的 API 配置，不证明响应中没有边缘注入。用浏览器型 HTML 请求与真实 DOM 另核注入路径；手动脚本仍使用统一的首次交互/6 秒延迟加载器。
- token 只经受控 API 进程通道或平台设置页用于配置；`status`/`verify` 的终端与证据输出全部脱敏，不从记忆、聊天记录或别的项目代码里抄——`site_tag`
  与 `site_token` 同形（都是 32 位十六进制），抄错不报任何错。
- **两条注入路径不得同时存在**：按实际静态自动脚本、手动初始化声明和浏览器 DOM 核实；即使 `auto_install=false`，观察到两条路径仍须处理。GraphQL 有历史流量不能掩盖重复注入。

### 验证

**验收不能停在「HTML 里有 `cloudflareinsights`」**——那只证明脚本在，不证明在收数据。
必须再用 GraphQL 查 `rumPageloadEventsAdaptiveGroups(filter:{siteTag}) { count }`，
`count > 0` 才算接通；`site_token` 填成 `site_tag` 不会报错，beacon 照样 200，
但会永远 0 数据。

**`count > 0` 本身盖不住上面两个坑**——两条注入路径同时打点、或 token 填成了
另一个 site 的，`count` 都可能是正数。真实项目复盘过这两个坑各出现一次，
都是脚本层面能查、GraphQL 数字本身查不出的：

```bash
node <rankup-skill-dir>/scripts/cf-analytics-setup.mjs verify <domain>
```

只读，不改 CF 配置。API 返回的 `auto_install` 与实际响应分开记录；首页请求明确带
`Accept: text/html`，非成功 HTML 不得通过。解析可执行 script 标签中带自动注入特征的静态声明与
手动初始化声明；`version` 字段只是特征，不证明来源，单份声明加 API false 时应继续核实，不能直接判配置错误；不把 hydration 序列化字符串或 token 的出现次数当成执行份数。
复杂注入或 token 不能解析时记未完成，转真实浏览器核实。token 仅在内存比较，输出脱敏。

HTTP 检查只能证明声明路径，不能证明延迟初始化已执行。另跑：

```bash
node <rankup-skill-dir>/scripts/analytics-beacon-check.mjs <url> --both \
  --navigate-selector '<站内真实链接 CSS>' --navigate-path '<目标 pathname>' --json
```

默认 `--window dedicated`。拿不到空闲 slot 时等待重试，默认最多 10 分钟，
`--wait-slot <秒>` 可调（`0` 表示不等待）；超时会报清楚的 dedicated-pool 错误，而不是
`open` 立刻失败。

来源归因另跑 `node <rankup-skill-dir>/scripts/ga4-attribution-probe.mjs --url '<落地页>?utm_source=chatgpt.com'`：首个 GA4 命中的 `dl` 要带 utm、`dr` 要是来源页；两者都空 GA4 就记 direct（2026-11-13 模板站 `page_referrer: ''` 加剥 query 导致约 95% direct）。每次运行算目标站一次真实访问。

必须在同一会话首次交互或超时后检查各 SDK 份数，再自然点击完成 SPA 导航重查；共享加载器
按 provider 在排程时去重，首次触发前后的 head 回放都不能重复注册。脚本 URL 存在、
资源请求发生、成功加载、真实发送与响应状态是不同事实，未知不能填通过。

**CF WA 加载链**：`beacon.min.js` 之后再加载带 hash 的第二段脚本（`beacon.min.js/<hash>`）
是 Cloudflare 的正常链，不算「重复加载」。判定 CF WA 成功的依据是实际发出了
`/cdn-cgi/rum` 或 `cloudflareinsights.com/cdn-cgi/rum` 请求（成功响应），不是 DOM 里有两段 script。

**Clarity**：除了看 `clarity.ms/tag/<id>` 是否加载，还要看 `*.clarity.ms/collect` 请求。
超时内 tag 已加载但没有 collect，标 `tag-loaded-no-collect`（warning，不算 fail），
并提示可能是扩展拦截。

**RUM 404 或请求失败不能凭猜测豁免。** 先区分脚本下载失败与上报失败，核对实际请求的
URL/方法/状态、静态及运行后脚本份数、API 配置、同一会话导航前后变化。再比较普通浏览器与
隔离且无扩展的测试环境；不能只凭一次失败断言某个扩展拦截，也不能把重复访问后的 404
无证据归为平台反刷。保留失败证据，只有自然操作产生的官方 SDK 请求能证明发送，禁止手造统计请求。

[Cloudflare 官方 FAQ](https://developers.cloudflare.com/web-analytics/faq/) 说明每页只能有一份
snippet，自动与手动上报端点不同。**仅在已证明重复注入、原生配置核实后仍不能消除边缘注入时**，
可按官方说明对相关 HTML 响应追加 `Cache-Control: no-transform`，保留现有缓存策略；
分别验证缓存 HIT、MISS、Cookie 旁路与非 HTML 响应，并重新确认手动 SDK 自然发送成功。
不将它推广为全站、所有响应一律禁用变换的默认规则。

**给已存在站点改 auto_install 的 PUT 坑**：本脚本目前只有 `enable`（新建时就是
`auto_install:false`），没有针对已存在 `site_info` 记录去改 `auto_install` 的
写路径。真要手动 `curl` 改，PUT 到 `/rum/site_info/<site_tag>`，**body 只需要
`{"auto_install": false}`**——site_tag 已经在 URL 路径里了，模仿 `enable`
那个 POST 端点的 body 形态多带一个 `zone_tag` 会被拒绝，报
`HTTP 400: 10004 web_analytics.configuration.api.malformedParams`
（2026-09-13 真实项目踩过一次）。

## 1. Microsoft Clarity

### 它是什么

免费的会话录制和热力图工具。GA4 能告诉你「哪些页面跳出率高」，
Clarity 能告诉你「用户到底在那个页面上做了什么」——鼠标轨迹、滚动深度、
愤怒点击（连续点同一个地方却没有响应）。两者并走，不是替代关系。

### 追踪代码

```html
<script>
(function(c,l,a,r,i,t,y){c[a]=c[a]||function(){(c[a].q=c[a].q||[]).push(arguments)};
t=l.createElement(r);t.async=1;t.src="https://www.clarity.ms/tag/"+i;
y=l.getElementsByTagName(r)[0];y.parentNode.insertBefore(t,y);
})(window, document, "clarity", "script", "<PROJECT_ID>");
</script>
```

`<PROJECT_ID>` 替换为 Clarity 控制台分配的值（形如 `<clarity-project-id>`）。
这是公开值，会出现在页面 HTML 里，不是秘密。

### 自动化

```bash
# 查看当前账号下所有项目
node <rankup-skill-dir>/scripts/clarity-setup.mjs status

# 创建新项目并拿到追踪 ID
node <rankup-skill-dir>/scripts/clarity-setup.mjs create --site example.com --name mysite
# 行业下拉必填（不选提交按钮禁用）；默认 Other，可用 --industry 覆盖，例如 Entertainment
node <rankup-skill-dir>/scripts/clarity-setup.mjs create --site example.com --name mysite --industry Other
```


## 2. Firebase

### 它是什么

Google 的应用开发平台。在 Rankup 的语境下主要用三件事：
1. **GA4 关联**——Firebase 项目关联 GA4 property，一个控制台看行为+事件数据
2. **Crashlytics / Performance Monitoring**——如果上了原生 SDK 才用得上，纯 Web 暂不涉及
3. **Remote Config / A/B Testing**——灰度实验框架，需要 SDK 支持

对纯 SSR 站（TanStack Start + Cloudflare Workers），GA4 已经独立埋好了，
Firebase 项目的主要价值是**把 GA4 property 归口到同一个 Google 账号下管理**，
以及为将来的 SDK 功能预留位置。

### 怎么做

推荐用 Firebase CLI（`npm install -g firebase-tools`）：

```bash
# 登录（只需一次）
firebase login

# 创建项目（--id 如果被占用会报错，换一个）
firebase projects:create --display-name "example" --id example-com

# 列出项目
firebase projects:list

# 添加 Web 应用（返回 config JSON）
firebase apps:create web "example" --project example-com
firebase apps:sdkconfig web --project example-com
```

也可以走控制台 UI：`console.firebase.google.com` → 创建项目 → 添加应用 → Web `</>` → 复制 config。


## 3. Ahrefs

### 它是什么

SEO 工具，核心能力是反向链接分析。在 Rankup 里用它：
1. **Site Explorer**——看竞品的外链从哪来、用什么锚文本、DR/UR 变化趋势
2. **Site Audit**——技术 SEO 健康检查（需验证所有权才能启动）
3. **排名跟踪器**——监控目标关键词的 SERP 排名变化
4. **Backlink 监控**——新增/丢失外链通知

与 `backlink` Skill 的关系：`backlink` Skill 驱动 Ahrefs 做盘点和执行，
Rankup 负责项目初始化和维持监控覆盖。

### 创建与验证

先用 `status` 查域名和工作区冻结项目。工作区存在冻结项目时，禁止新建任何项目；废弃的预览域名项目应及时删除。创建前后都按域名回查，向导「完成」可能重复建项，只留一个目标域名项目。

优先在所有权设置用「谷歌搜索控制台」关联验证：按[搜索平台的账户选择规则](search-platforms.md#账户与授权页面)选择 Google 账户，点「重新检查状态」并回读验证结果。数分钟未通过再用 DNS TXT。

**2026-10-03 实测更新**：创建向导现在先出「从GSC导入 / 手动添加」二选一卡片（脚本已适配）；所有权步骤里「谷歌搜索控制台」
要求先**连接 Google 账号（OAuth，必须用户本人授权）**，未连接时选了账户也一直「所有权未验证」。此时用
`ahrefs-setup.mjs create|verify --site <域名> --dns`：令牌从页面 DOM 读（`ahrefs-site-verification_…`），经 Cloudflare API
给 apex 加一条 TXT（记 record id），再点「重新检查状态」直到「所有权已验证」，不授权任何账号。新项目建成后默认带
Site Audit（每周排程，首抓取在向导完成时开始）。`enable-wa ... --json-file <路径>` 把 data-key 写进 `.rankup/analytics-ids.json`
的 `ahrefsWaDataKey`。

```bash
# 查看 Dashboard 上的项目列表
node <rankup-skill-dir>/scripts/ahrefs-setup.mjs status

# 创建新项目（所有权验证可稍后补）
node <rankup-skill-dir>/scripts/ahrefs-setup.mjs create --site example.com --name mysite

# 通过已关联的 GSC 账户验证所有权
node <rankup-skill-dir>/scripts/ahrefs-setup.mjs verify --site example.com

# 启用 Web Analytics（Dashboard「总访问量」监控）并获取追踪脚本
node <rankup-skill-dir>/scripts/ahrefs-setup.mjs enable-wa --site example.com

# 如果已知项目 ID（见 .rankup/integrations.md），可直接指定以跳过 Dashboard 查找
node <rankup-skill-dir>/scripts/ahrefs-setup.mjs enable-wa --site example.com --project-id 12345678
```

### 所有权验证

项目创建后可能处于「冻结」状态。验证方式：

| 方式 | 操作 | 推荐场景 |
|---|---|---|
| DNS TXT 记录 | 在 Cloudflare DNS 添加 Ahrefs 指定的 TXT 记录 | GSC 关联验证数分钟未通过时 |
| HTML 标签 | 在 `<head>` 添加 `<meta name="ahrefs-site-verification" content="...">` | 代码能快速部署时 |
| HTML 文件 | 在根目录放置验证文件 | Workers 站点不方便（需要额外路由） |
| Google Search Console | 连接 Google 账号自动验证 | GSC 已接入且愿意授权 Ahrefs 读 GSC 数据 |


### Web Analytics（总访问量监控）

Ahrefs 自有的流量追踪脚本，独立于 GA4。Dashboard「总访问量」列需要它才会显示数据。

追踪脚本（**一律延迟加载，与 GA4 同理**）：

```html
<!-- 同步版（Ahrefs 官方文档给的，不要用） -->
<script async src="https://analytics.ahrefs.com/analytics.js" data-key="<DATA_KEY>"></script>

<!-- 延迟版（实际使用这个，requestIdleCallback 回退 setTimeout） -->
<script>
(function(){var f=function(){var s=document.createElement('script');
s.async=1;s.src='https://analytics.ahrefs.com/analytics.js';
s.dataset.key='<DATA_KEY>';document.head.appendChild(s)};
typeof requestIdleCallback==='function'?requestIdleCallback(f):setTimeout(f,3500)})();
</script>
```

`<DATA_KEY>` 由 `enable-wa` 命令输出。这是公开值。
延迟加载对 WA 数据采集没有影响（会话级数据，晚几秒不丢），LCP 零影响。
**验证**：部署后在 Ahrefs Web Analytics 设置页点「Recheck installation」，
看到「Script installed」即可——`curl` grep 只证代码在，不证数据流向正确。【实测 2026-09-03】

> **键必须与目标项目逐字核对，别的项目的键不会报任何错。**
> 实测过一次事故：站点埋的 `data-key` 属于同账号下的另一个项目。
> 表现是——HTML 里有 script（绿）、真实浏览器里请求确实发出（绿）、
> 接口不报错，**数据只是流进了别人的面板**。两个最常用的验证手段全部失效。
> 唯一有效判据：打开该项目的 **Web Analytics 设置页**，把上面显示的键和
> 代码里的字符串**逐字比对**。
>
> 另有一个同源陷阱：判断某项目「有没有启用 Web Analytics」时，
> 不要看别的项目的 Web Analytics 项目切换器——**那个下拉框只列已有数据的项目**，
> 没数据的新项目不会出现，看起来就像「这个项目不存在」。
> 要去**账号级的项目总览**确认。

> **TanStack Start 注意**：`head()` 的 `scripts` 数组不渲染 `data-*` 属性，
> 需要在 `RootDocument` 的 JSX `<head>` 中直接写 `<script>` 标签。


## 各站的实际取值放哪里（不要写回本文档）

Project ID、measurementId、appId、`data-key`、埋码位置——这些**逐站不同**，
属于项目侧资产，一律记在 `<project>/.rankup/integrations.md`，
**不进本 Skill**。本 Skill 由 `scripts/validate-rankup.mjs` 断言项目中立，
把站点清单写回这里会直接让门禁失败。

这条不只是洁癖。本文档一度维护过一张跨站的 `data-key` 清单，
而其中一行记的是**错误的键**——那枚键属于另一个项目。
错误的键在两个常用判据下和正确的键完全一样（HTML 里有 script、
浏览器里请求确实发出），于是这个错误值被当成事实沿用，
并且会被下一个建站的人照抄。**清单放在离事实最近的地方，才有人去修它。**

## 新站接入清单

每建一个新站，按此清单依次执行：

```
□ 0. GA4：控制台建媒体资源 → 拿 Measurement ID → gtag / Zaraz 注入 → 线上 grep 到 G- ID + 实时报告有会话（预览域即可）
□ 1. Clarity：clarity-setup.mjs create → 拿到 ID → 写进 <head>
□ 2. Firebase：firebase projects:create → firebase apps:create web → 记录 config
□ 3. Ahrefs：先查冻结项目和目标域名 → ahrefs-setup.mjs create → verify 优先关联 GSC，数分钟未通过再用 DNS TXT → 按域名回查唯一项目
□ 4. Ahrefs WA：ahrefs-setup.mjs enable-wa → 拿到 data-key → 写进 <head>（requestIdleCallback 延迟加载，同 GA4）
□ 5. 部署站点（确认追踪代码上线）
□ 6. 去各平台确认数据开始采集（Ahrefs WA 用设置页「Recheck installation」验证）
```

完成任一步骤后，**立刻回写到 `.rankup/integrations.md`** 打 ✅ 并附证据和日期。`rankup review` 会逐项线上实测验证这张清单——不记就等于没做。详见 [`lifecycle/stage-5-launch.md`](lifecycle/stage-5-launch.md) 段 5 接入清单。

## 接入通用规则：分析与同意

> 2026-11-27 从 `integrations.md`「分析与搜索平台接入」并入。

一个站上线之后要接的那一批：搜索平台（GSC / Bing Webmaster / IndexNow /
外链工具的站长版）与分析（无 cookie 计数 / GA4 / 会话录制类）。
下面是剥掉具体站点之后仍然成立的规则。

### 顺序：先改隐私声明，再注入脚本

**动手接任何分析之前，先 grep 自己站上 privacy / terms / 页脚里关于追踪的措辞。**
不是先研究怎么注入。

这类文案往往写得很早、写得很实（「本站不运行任何分析脚本」「除基本的页面计数外
不做追踪」），而且**没人记得它存在**。脚本一上线，那几句立刻变成虚假陈述。
更糟的是有些站还写过「上线前会先更新本页并点名具体工具」这种承诺——
那是一条必须履行的义务，不是客套话。

会话录制 / 热图类工具**必须单独点名**，不能并进「我们使用分析工具改进服务」
这种句子里。它记录的是用户在你页面上的实际操作过程，
比页面计数严重一个量级，读者有权知道。

### 第三方 snippet 里「写法很旧」的地方，往往是契约

官方埋点 snippet 常有一些看着该现代化的写法。改写之前先假设它们有原因。

最典型的一个：把 `function f(){queue.push(arguments)}` 改成
`const f = (...args) => queue.push(args)`。两者看着等价，
但有些 SDK 依赖的正是那个 **Arguments 对象**，换成真数组之后：
脚本正常下载、全局函数存在、队列里也确实有东西，
**但一条上报请求都不发，cookie 也不写，控制台没有任何报错**。
唯一的症状是「后台报表里永远是 0」，而那要等好几天才有人发现。

**由此得到的验收纪律：不要用「脚本加载了吗」当接通的判据。**
必须验到**一次真实上报**：清空 cookie 与本地存储 → 重新加载 →
（若有同意门槛）点同意 → 等几秒 → 同时检查
① 该设的 cookie 是否出现、② 资源列表里有没有那条 collect / 上报请求。
三项齐全才算接通，缺一项都可能是「装上了但不工作」。

### 同意门槛：把「不加载」做成结构，不是靠自觉

同时接了需要同意的分析（GA4、会话录制）和不需要同意的无 cookie 计数时：

- 所有需要同意的脚本走**同一个加载入口**，那个入口自己再查一次同意状态。
  散落在各处的 `if (consent)` 迟早漏一个。
- 同意状态是**三态**：`granted` / `denied` / **还没问过**。
  后两者都不加载，但只有「还没问过」才弹。合成布尔值之后，
  拒绝过的人每次访问都会被重新问一遍——这是这类同意条最被讨厌的地方。
- 加载函数要**幂等**。同意条可以被重新打开，用户可能连点两次同意；
  没有这道闸就会插进两份埋点，后台看到的是双倍数据，且不报任何错。
- **撤回入口必须常驻每一页**（页脚一个按钮即可）。撤回要和给予一样容易。

顺带一个反直觉的好处：**同意门槛顺带解决了首屏预算的冲突。**
「这两家合计几十 KB，和首屏 N 秒的硬约束有摩擦」这个担忧，
在同意之前不加载的结构下自动消失——绝大多数首次访问在用户做出选择之前
就已经完全可用。反过来说，「为了性能不做同意条」这个论证站不住。

### 边缘注入型的分析：仓库零代码，但字节要照记

有些平台（尤其是你的 CDN 自家的）在检测到站点就在同一个账号下时，
会提供「自动注入」——埋点由**边缘在响应里插入**，仓库里没有任何痕迹。
省掉一次改代码，但有两个后果必须写进记录：

1. **它不受你的同意门槛管辖**（它通常无 cookie、不识别个人，所以这样是合规的），
   意味着它是每个访客都会下载的；
2. **字节仍然要算在首屏账上**。实测这类 beacon 可能比你自己写的整套同意条 +
   加载器还大一倍多。仓库里搜不到 ≠ 不要钱。

验收方式也不同：改完代码 grep 产物是没用的，
必须**打开线上页面看资源列表里有没有它**。

### 性能归因：复测并核对资源，别按「这轮加了什么」推

接完分析之后用 `pagespeed.mjs collect` 复测，再用 OpenCLI 驱动用户 Chrome
查看实际资源加载；分数下降时先核对第三方脚本是否加载及耗时，再归因。
没有可比的屏蔽前后数据时，归因写「未知」。

两条必须一起遵守的量测纪律：

- **移动端单次 Lighthouse 的方差能到 5–6 分。** 至少跑三次、报区间。
  拿单次结果去和历史基线作差，会得出完全虚构的「回归」。
- **换了测量目标就不是同一个基线。** 上线后正式域取代了预览域（尤其是
  绑定自定义路由之后预览域常被自动停用，旧口径再也复现不了），
  此时新旧数字之间混着换主机的影响，分不干净。
  **必须把这一点写在数字旁边**，否则下一个人会拿它当「加了脚本掉了 N 分」的证据。

### 向导「看起来没反应」时重试，会静默建出重复实体

多步建站向导（建项目 / 建媒体资源 / 加站点）的最后一步失败时，
有些后台**页面纹丝不动**，只在角落闪过一个立刻消失的错误提示。
按「刚才没生效」重试，结果是账号里多出一个一模一样的实体 ——
每次点击其实都成功创建了主实体，失败的只是最后那个子步骤
（常见的是排期、配额、套餐限制），而向导没把这两件事分开告诉你。

这种重复往往不是你发现的，是站主打开自己的面板看见两条同名记录才发现的。

**判据，对所有「多步向导 + 最后一步提交」的后台通用：**

1. **重试之前，先去列表页确认上一次到底有没有建成。**
   向导页面本身不可信——它可能因为某个非关键子步骤失败而停在原地，
   而主实体早就落库了。
2. **收尾必须回列表数一遍数量。** 「我只点了一次创建」不构成证据：
   一次成功创建 + 一次失败子步骤，在界面上和「两次都失败」长得一模一样。
3. 清理重复属于**破坏性操作**：删之前要从条目自身读出它的 id
   （卡片菜单里的设置链接通常带 `/<id>/`），确认删的是哪一个，
   不要靠「它排在列表上面」这种位置推断——排序规则随时会变。

### 记录漂移：文档写了「已改成 X」，代码里还是旧值

上线前后最容易出现这种漂移的是**脚本里的默认值**——它不出现在任何命令行里，
平时没人看得见它没跟着改。

真实后果长这样：部署校验脚本的默认 origin 还指着已经停用的预览域，
跑出来「所有页面都不一致」，线上内容是 CDN 的错误页文本。
**看起来像部署把整站弄坏了，实际是在验一个已经不存在的主机。**

**判据：在文档里写下「某某已经改成 X」的同时，grep 一遍代码里还有没有旧值。**
写文档的那一刻是唯一还记得这件事的时刻。

