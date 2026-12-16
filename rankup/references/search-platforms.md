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

用 `scripts/cf-builds-connect.mjs --deploy-command "<部署成功后提交 IndexNow 的完整命令>"` 配置 Workers Builds；核对推送情况时读 Cloudflare 触发器配置（`GET /accounts/{id}/builds/workers/{script_tag}/triggers`）与构建日志（`GET /accounts/{id}/builds/builds/{build_uuid}/logs`），不要只看 `package.json`。推送必须在部署**完成之后**跑；失败标红 CI，但部署已成功时不误称回滚。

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

```js
async function captureDownloadedBlob(clickIt, waitMs = 800) {
  const orig = URL.createObjectURL
  const blobs = []                                   // ← 每次调用一份新的，绝不跨调用累积
  const wrapper = function (b) { blobs.push(b); return orig.call(URL, b) }
  try { URL.createObjectURL = wrapper } catch { /* 属性被冻住，装不上 */ }
  const installed = URL.createObjectURL === wrapper   // ← 装没装上，当场记，别事后猜
  let displaced = false
  try {
    clickIt()                                        // 点「下载验证文件」
    await new Promise((r) => setTimeout(r, waitMs))
  } finally {
    // 只有还是我们那层时才写回；否则说明页面在我们之上又换了一次实现，
    // 硬覆盖回去等于把页面自己的实现抹掉。
    if (URL.createObjectURL === wrapper) URL.createObjectURL = orig
    else displaced = true
  }
  if (blobs.length) return { ok: true, 个数: blobs.length, 内容: await blobs[0].text() }
  // 三种「拿不到」不是一回事，别塌成一句「没抓到」：
  if (!installed) return { ok: false, 原因: "hook-not-installed —— 钩子没装上（属性被冻住 / 注入被拦）" }
  if (displaced) return { ok: false, 原因: "hook-displaced —— 页面换了下载实现，我们那层被顶掉了" }
  return { ok: false, 原因: "no-blob-observed —— 钩子在，但这次点击没走 createObjectURL（可能是直链下载）" }
}
```

### GSC 数据读取（接口优先、浏览器兜底）与写操作分工

- **只读取数优先走 Search Console API**（`scripts/gsc-api.mjs`，零依赖，默认读 `~/.config/gsc-api/oauth.json` 或 `~/.config/gsc-api/sa.json`，支持 `sites` / `query` / `ai` / `sitemaps` / `inspect`）：普通搜索效果按 `query,page,date,country,device` 自动翻页不截断；生成式 AI 效果（`scope: generativeAi`，数据自 2026-05-18 起）返回点击、展示与 CTR（无 `query` 与 `position` 维度），无行记「无数据」不写 0。
- **浏览器兜底**：仅在无 API 凭据或需核对界面专属视图时回退 `scripts/gsc-export.mjs` / `scripts/gsc-daily-readback.mjs` / `webmaster-sitemap.mjs gsc status`。
- **写操作仍走浏览器**：提交 sitemap 用 `scripts/webmaster-sitemap.mjs gsc submit`、删除重复的已提交 sitemap 用 `scripts/gsc-sitemap-remove.mjs --property <资源ID> <sitemap网址...>`（只删提交记录，不动已收录页面）、请求编入索引（可选）一律先入全机队列 `scripts/gsc-queue.mjs`（老入口 `scripts/gsc-request-indexing.mjs` 自动走队列，见下节）、移除网址用 `scripts/gsc-remove-urls.mjs`、添加只读用户用 `scripts/gsc-add-user.mjs`。

### GSC 索引与 Bing 主动提交

- **GSC 默认只到「验证 + 提交 sitemap」为止**，不逐页手工点「请求编入索引」（额度是账号级的，见下节；且「已抓取但未编入索引」是内容问题，重复提交无效）。确需催收录（域名有旧站历史或重点页久未抓）时，只用 `scripts/gsc-queue.mjs add`（或老入口 `scripts/gsc-request-indexing.mjs`），禁止手工逐页点、禁止绕开队列直接起浏览器提交。
- **GSC 请求编入索引：全机统一队列**见下一小节，用法只写在那里。
- **Bing URL Submission**（每次 ≤10 条）可按需使用；注意输入框是 React 控件，自动化设值需走 `HTMLTextAreaElement.prototype.value` setter 再派发 `input` 事件。

### GSC 请求编入索引：全机统一队列

「请求编入索引」的额度是 **Google 账号级的滚动 24 小时硬配额**（后端返回 RESOURCE_EXHAUSTED，页面文案含「配额」），不是每站、每任务线各一份；实测同一窗口内约能收 6–7 条（缺省按 6 条算，`gsc-queue.mjs set-limit <n>` 改）。几条任务线各自直接跑脚本会互相抢额度，重要页面反而没交上；高频还会触发反滥用限流（后端 PERMISSION_DENIED，页面上是「提交您的索引编制请求时出现了问题」）。所以**全机只有一个队列、一个消费者**：

```bash
# 入队（来源填任务线名；优先级 urgent/high/normal/low 或 0–100，缺省 normal；同一地址重复入队合并、优先级取大）
node <rankup-skill-dir>/scripts/gsc-queue.mjs add --property sc-domain:example.com --source <任务线名> --priority high [--recrawl-before <ISO时间>] <url...>
node <rankup-skill-dir>/scripts/gsc-queue.mjs add --property sc-domain:example.com --sitemap https://example.com/sitemap.xml
node <rankup-skill-dir>/scripts/gsc-queue.mjs add --from-json items.json   # [{url, property?, priority?, source?, note?, recrawlBefore?}]；不给 property 按已验证资源推断
# 一条命令看全貌：队列内容（按提交顺序）、滚动 24 小时已用额度、下个窗口何时开、消费者忙不忙、近期账本
node <rankup-skill-dir>/scripts/gsc-queue.mjs status [--json]
# 消费一轮（add 默认会顺带跑一轮；窗口没开就只入队）
node <rankup-skill-dir>/scripts/gsc-queue.mjs drain [--dry-run] [--max N]
# 管理
node <rankup-skill-dir>/scripts/gsc-queue.mjs remove|retry <url...>        # 拿掉 / failed 的重新入队
node <rankup-skill-dir>/scripts/gsc-queue.mjs record --url <u> --at <ISO时间> [--property p] [--source s]   # 补记队列之外已提交的（占额度）
node <rankup-skill-dir>/scripts/gsc-queue.mjs import-state <旧--state文件...>   # 老状态文件里近期 requested 的补进账本与去重历史
```

- **老入口照旧能用**：`gsc-request-indexing.mjs` 的参数、`--state` 文件与退出码（0 全处理完 / 1 有失败 / 2 还在排队）不变，内部改为「入队 → 顺带消费一轮 → 把你这批 URL 的结局写回 `--state`」；另有 `--source`、`--priority`、`--no-drain`。消费优先轮到当前窗口已提交少的站，同轮优先重点站，再按页面优先级和入队时间挑页面，不一定先轮到调用方自己的；没轮到的留在队列里，不会丢，也不用再调。
- **消费规则**：同一时刻只有一个消费者（`drain.lock`，持有者进程死了或 15 分钟没心跳即可接管）；浏览器 worker 只认消费者的令牌（环境变量 `GSC_QUEUE_WORKER_TOKEN`，持锁期间有效），没有有效令牌时 `gsc-request-indexing.mjs` 一律走队列路径、不会起浏览器。提交前先用 Search Console API 零配额 `inspect`，已收录（PASS）的直接出队不占额度；若条目带 `recrawlBefore`（改版发布 ISO 时间）且 `lastCrawlTime` 早于该时间（或未知），则保留待办并带 `--request-indexed` 提交重抓。窗口已满或闸门关着时不碰浏览器，只顺手 inspect 清理已收录的待办。撞配额（RESOURCE_EXHAUSTED）闸门关到账本里最早一条滚出窗口之后；遇限流（PERMISSION_DENIED）冷却 30 分钟，都不计失败次数；普通失败按次数退避，累计 4 次转 `failed`，需要 `retry`。已请求过的地址 14 天内不会重新入队（重复请求不改队列顺序，只白费额度）。
- **macOS 每日自动消费**：`node scripts/gsc-queue-daily.mjs --install [优先域名...]` 安装用户任务 `~/Library/LaunchAgents/dev.rankup.gsc-queue-daily.plist`，每刻钟按剩余名额消费，登录未恢复则下次重试，日志用 `tail ~/Library/Logs/dev.rankup.gsc-queue-daily.log` 查看。
- **账本要如实**：只有消费者记账。队列之外交过的请求（手工、别的工具）必须用 `record` 补记，否则队列会以为还有名额而撞限；撞限时闸门按账本推算，账本为空则先停 6 小时。
- **位置与排错**：队列与账本在 `~/.rankup/state/gsc-queue/queue.json`（机器级运行状态，不进 Git；`GSC_QUEUE_DIR` 或 `RANKUP_HOME` 可改；只在跑浏览器的那台机器上有一份）；临时文件在 `/tmp/gsc-queue/`，每轮结束即清。队列文件损坏时不会自动重置，需人工检查。API 不可用时设 `GSC_QUEUE_NO_INSPECT=1` 或加 `--no-inspect`，只靠浏览器侧核对。离线测试：`node --test tests/gsc-queue.test.mjs`。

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
