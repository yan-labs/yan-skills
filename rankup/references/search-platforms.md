# 搜索平台接入：站长工具与 IndexNow

段 5 · 上线与接入子环节。新站先只读自检：`node scripts/site-onboard.mjs --domain <域名> --repo <仓库> --check`，确认缺项后去掉 `--check` 执行（统计验收见 [`analytics-platforms.md`](analytics-platforms.md#先看这张顺序表)）。

## 接入顺序表（按依赖排，不按重要性排）

IndexNow 不依赖任何第三方账号，排在最前；先上线推内容，不被账号问题卡住。

| 顺序 | 动作 | 依赖 | 脚本 |
|---|---|---|---|
| 1–2 | IndexNow 密钥路由上线 + 首次全量推送 | 无 | `indexnow-submit.mjs --generate-key` + 推送 |
| 3 | GSC 网域资源 + DNS TXT 验证 | Google 账号、DNS | `gsc-domain-verify.mjs add-site --domain <域名>` |
| 3a | GA4 与 GSC 关联 | GSC + GA4 就绪 | `ga4-gsc-link.mjs list/link/status` |
| 3b | GSC API 只读可读核验（服务账号方案加只读用户） | GSC 就绪 + API 凭据 | 服务账号方案跑 `gsc-add-user.mjs --property sc-domain:<域名> --email <SA邮箱> --permission restricted`；拥有者只读 OAuth 方案直接 `gsc-api.mjs sites` 确认可见 |
| 4 | Bing Webmaster 从 GSC 导入 | 已验证 GSC | `bing-import-from-gsc.mjs --sites <域名> --sitemap` |
| 5–6 | Naver（韩国）/ Yandex（俄语与全球） | 对应账号 | 见 [`search-platforms/regional.md`](search-platforms/regional.md) |
| 7 | 各平台提交 sitemap | 已验证资源 | `webmaster-sitemap.mjs` |
| 8 | 每次发布自动推 IndexNow | 无 | 焊进部署命令（见下） |

## 1–2. IndexNow

Bing、Yandex、Seznam、Naver 共享 IndexNow（**Google 不参与**）。返回 200/202 仅代表队列接收，不等于已收录。

```bash
node <rankup-skill-dir>/scripts/indexnow-submit.mjs --generate-key
node <rankup-skill-dir>/scripts/indexnow-submit.mjs --site-url https://example.com --key <密钥>          # 全量从线上 sitemap 取
node <rankup-skill-dir>/scripts/indexnow-submit.mjs --site-url https://example.com --key <密钥> /a /b    # 指定路径
```

- **密钥由应用层路由提供，不放静态目录**：静态目录文件会遮蔽应用路由，轮换需重构建；`INDEXNOW_KEY` 是公开值（可进 git，加注释标明非机密）。
- **三个防坑**：① 脚本默认先 GET 校验密钥文件逐字节匹配，防止密钥未上线时接口照样回 200 却静默丢弃整批；② URL 列表始终从线上 sitemap 取，不硬编码数组；③ `host` 与每条 URL 主机名（含 `www.`）完全一致，否则 422。
- **遇 `403 UserForbiddedToAccessSite` 先轮换密钥**：确认线上密钥 200 且内容一致后直接换新 key 部署重推（每个 key 全量最多推 1 次、重试 1 次）。
- **部署就绪判定**：线上 revision 等于 HEAD，或是 HEAD 祖先且其间无部署相关文件改动，均算已部署（避免纯文档提交永远等不到相等）。

### 挂进发布流程（这一节是规则，不是建议）

**收尾通知必须焊进每一条实际部署命令（本地 ship 与 Cloudflare Workers Builds 触发器）**——漏掉不会让测试变红的步骤绝不交给人记。把通用脚本复制到项目仓库 `scripts/indexnow-submit.mjs`，不引用外部 Skill 目录：

```bash
pnpm exec wrangler deploy --config dist/server/wrangler.json && node scripts/indexnow-submit.mjs --site-url "$SITE_ORIGIN" --key "$INDEXNOW_KEY" --days 2
```

用 `scripts/cf-builds-connect.mjs --deploy-command "<上面的部署命令>"` 配置 Workers Builds；核对推送情况时读 Cloudflare 触发器配置（`GET /accounts/{id}/builds/workers/{script_tag}/triggers`）与构建日志（`GET /accounts/{id}/builds/builds/{build_uuid}/logs`），不要只看 `package.json`。推送必须在部署**完成之后**跑；失败标红 CI，但部署已成功时不误称回滚。

### 无状态 lastmod 窗口与页面日期

- 新站部署命令默认带 `--days 2`：递归展开 sitemap，仅推 `lastmod >= 今天(UTC 零点) - N 天` 及缺/不可解析 `lastmod` 的 URL；无近期变动 exit 0 跳过；首次或换 key 用 `--all`；不依赖本地 `.rankup/indexnow-last.json` 状态文件（CI 每次无状态，避免全量重推）。
- `lastmod` 自动从内容源 Git 历史与真实 `updated` 字段取较大者，不手填或填构建当天（见 [段 4](lifecycle/stage-4-prelaunch.md#sitemap-的内容日期)）。
- 新增/改页上线后，GSC 另跑 `webmaster-sitemap.mjs gsc submit` 重提受影响 sitemap；改 robots meta / canonical / hreflang 等非内容抓取指令时手动 `--all` 强推一次。

## 3–6. 站长工具的所有权验证

**优先「网域」资源（DNS TXT 验证）**，覆盖全部子域与协议；无 DNS 权限才用 HTML meta 标签（`msvalidate.01` / `google-site-verification` / `naver-site-verification` / `yandex-verification`）。

### 账户与授权页面

- **禁止替用户点「授权访问你的 DNS 服务商账号」**：切到「任何 DNS 提供商」取 TXT 值，用 DNS API 写入记录再验证，不交出长期 DNS 账号权限。
- **Bing 默认从 GSC 导入**：登录掉线先点「登录 → 使用 Google 登录」，账户选择器无说明选第一项；遇密码、二次验证、验证码或首次 OAuth 同意页停下。需要走 DNS CNAME 验证时显式传 `--verify cname`（写入 Cloudflare 后查 DoH 再验证）。
- 若设了 `HTTPS_PROXY`，务必把 `api.cloudflare.com` 加进 `NO_PROXY`（如 `NODE_USE_ENV_PROXY=1 NO_PROXY=api.cloudflare.com node scripts/gsc-domain-verify.mjs add-site --domain <域名>`）。
- 原则：**一次性验证文件 / DNS TXT > 长期 OAuth 授权**；文件比 meta 更省页面字节。若平台只提供「下载验证文件」按钮，内容必须从真实产物读取（不要猜「文件内容 = token」），可在页内临时包 `URL.createObjectURL` 并在 `finally` 中还原以捕获真实 blob 字节。

### GSC 数据读取（接口优先、浏览器兜底）与写操作分工

- **只读取数优先走 Search Console API**（`scripts/gsc-api.mjs`，零依赖，默认读 `~/.config/gsc-api/oauth.json` 或 `~/.config/gsc-api/sa.json`，支持 `sites` / `query` / `ai` / `sitemaps` / `inspect`）：普通搜索效果按 `query,page,date,country,device` 自动翻页不截断；生成式 AI 效果（`scope: generativeAi`，数据自 2026-05-18 起）返回点击、展示与 CTR（无 `query` 与 `position` 维度），无行记「无数据」不写 0。
- **浏览器兜底**：仅在无 API 凭据或需核对界面专属视图时回退 `scripts/gsc-export.mjs` / `scripts/gsc-daily-readback.mjs` / `webmaster-sitemap.mjs gsc status`。
- **写操作仍走浏览器**：提交 sitemap 用 `scripts/webmaster-sitemap.mjs gsc submit`、请求编入索引（可选）用 `scripts/gsc-request-indexing.mjs`、移除网址用 `scripts/gsc-remove-urls.mjs`、添加只读用户用 `scripts/gsc-add-user.mjs`。

### GSC 索引与 Bing 主动提交

- **GSC 默认只到「验证 + 提交 sitemap」为止**，不逐页手工点「请求编入索引」（配额约 10 条/天，且「已抓取但未编入索引」是内容问题，重复提交无效）。确需催收录（域名有旧站历史或重点页久未抓）时，只用 `scripts/gsc-request-indexing.mjs`（带断点续跑与配额自动停），禁止手工逐页点。
- **Bing URL Submission**（每次 ≤10 条）可按需使用；注意输入框是 React 控件，自动化设值需走 `HTMLTextAreaElement.prototype.value` setter 再派发 `input` 事件。

## 6. 提交 sitemap

```bash
# 只读查状态（Bing 的 --site 必须带尾斜杠，否则读到 0 行）
node <rankup-skill-dir>/scripts/webmaster-sitemap.mjs gsc    status --property sc-domain:example.com
node <rankup-skill-dir>/scripts/webmaster-sitemap.mjs bing   status --site https://example.com/
node <rankup-skill-dir>/scripts/webmaster-sitemap.mjs yandex status --site https://example.com

# 提交（sc-domain 必须用完整 URL，脚本已自动补全）
node <rankup-skill-dir>/scripts/webmaster-sitemap.mjs gsc    submit --property sc-domain:example.com --sitemap https://example.com/sitemap.xml
node <rankup-skill-dir>/scripts/webmaster-sitemap.mjs bing   submit --site https://example.com/ --sitemap https://example.com/sitemap.xml
node <rankup-skill-dir>/scripts/webmaster-sitemap.mjs yandex submit --site https://example.com --sitemap https://example.com/sitemap.xml
```

- **双证人原则**：每次点击前后截图落 `.rankup/evidence/webmaster-sitemap-<ts>/`，`not-listed` 不等于失败，以 `05-after-submit-click` 截图为准；项目若已有 Bing 一键 API key 可改走纯 HTTP `SubmitFeed`。
- **实测防坑**：
  1. **核对资源 ID，别选错父域**：网域资源覆盖子域，单条操作能成功但聚合流量数字会串站。
  2. **别用 `opencli extract` 读后台**（会吐出上百万字符 base64 图片），改用 `eval` 读 `innerText`；属性走 URL 参数（`?resource_id=` / `?siteUrl=`），不点下拉选择器。
  3. **精确点击**：GSC 有「提交」和「提交反馈」会撞词；Bing 需先点「Submit sitemap / 提交网站地图」才会挂载输入框（中文是「网站地图」不是「站点地图」）；且需走真实 CDP 点击，不要页内 `el.click()`。
  4. **验收口径**：重复提交幂等，「在列表里」不算生效，看状态转 `Processing` 或隔天「上次读取」前进；站点仍 `Disallow: /` 时 GSC 报「无法抓取」属正常，放开索引后转正。
- AITDK GEO 复核用 `scripts/aitdk-opencli.sh <url> [session] [out] --geo-only`（最长等 180s）。

## 7. Bing Keyword Research（免费实测源）

验证后可用 `bing.com/webmasters/keywordresearch` 看 Bing 实测分国家展示数与前十 URL（比 Google Keyword Planner 免注册漏斗且给精确数）。

- **硬纪律：先查 2–3 个已知有量的同类词作对照组**，「No data」与取数失败完全同形。
- 只能比跨词相对比例，不能直接换算 Google 月搜，报数注明「Bing 实测展示 / N 个月」。

## 8. 根目录文件与抓取指令补充

- **`robots` meta 只写上限，不写默认的 `index, follow`**：`<meta name="robots" content="max-snippet:-1, max-image-preview:large, max-video-preview:-1">`。
- **`/.well-known/security.txt`**：`Expires` 必填且会过期，构建期生成或记续期提醒；`public/` 下点目录 Vite 会拷贝，构建后 `ls` 核实。
- **`ads.txt`**：接广告当次一起上；不建议加 `humans.txt`。
- **`twitter:image:alt`** 与 `og:image:alt` 独立校验，不能只配其一。
- **回写 `.rankup/integrations.md`**：记 IndexNow 密钥路由/推送结果、站长资源 ID/验证日期、sitemap 状态与快照日期、以及尚未收敛的已知差异。
