# 产品发布平台 runbook（Product Hunt 一类）

段 6 · 外链的一条分发渠道，只能正经发一次，踩坑全在流程细节里。以 Product Hunt 为准；同类平台（BetaList、Uneed、Peerlist、Launching Next）表单字段不同，判断顺序通用。

## 零、先决条件：账号形态是硬门槛，不是产品

必须是看起来像真实用户的个人号：头像、ID、简介齐全，且平时真的用它投票评论。被判定为品牌号会导致发帖与评论被禁用。动手之前先问站主「这个号是个人号还是品牌号」；新注册的空号发首帖风险最高。

## 一、素材：先备齐再开表单

字数与尺寸 2026-08-24 复核：字数上限来自发布表单自己的计数器，图片尺寸来自平台帮助中心「How to post a product」原文。

| 素材 | 要求 | 备注 |
|---|---|---|
| 名称 | 40 字（计数器 `12/40`） | 只写产品名，不塞描述和 emoji |
| tagline | 60 字（计数器 `56/60`） | 超一个字保存不了 |
| description | 500 字（计数器 `492/500`） | |
| 标签 | 最多 3 个（Select up to three launch tags） | |
| 缩略图 | 正方形，推荐 240×240；GIF <3MB | 官方只对 GIF 给体积数字；平台常自动从站点抓一个，多半够用 |
| 画廊图 | 推荐 1270×760；2 张起才显示，表单建议 3 张以上 | 第一张被当作社交分享预览图 |
| 图片格式 | 上传控件 `accept` 实测 `image/gif, image/jpeg, image/png, image/webp` | webp 收 |
| 首条评论 | maker 本人视角 | 转化率最高的一块，不省 |

这些数字只在发布/编辑表单里看得到（`/posts/<slug>/edit`，需登录 maker 账号），公开页上没有。画廊图用真实产品截图而非做好的宣传图，每张展示一个具体功能，不叠字不加边框；平台自动抓的 OG 卡可留作第一张，但不能只有它。

## 二、图片上传：用专用工具，不要点按钮

不要点上传按钮：点了弹出系统级文件选择框，自动化连接器关不掉，渲染进程冻死，`eval` 与 `screenshot` 全超时，该标签页无法恢复。正确做法：用 `find` 或 `read_page` 定位 file input 元素本身拿 ref，再用连接器的专用文件上传工具把本地路径写进该 ref，可一次传多个（实测 4 个文件 786KB 一次成功）。

| 驱动 | 命令 |
|---|---|
| OpenCLI | `opencli browser <session> upload [target] <files...>`（返回 JSON `{uploaded, files, file_names, target, matches_n}`；`target` 省略取页面第一个 file input） |
| Chrome 连接器 | `file_upload` |

PH 的缩略图、画廊控件都是 `<input type="file" accept="image/gif, image/jpeg, image/png, image/webp" multiple>`，画廊可一次 `upload` 全推进去。

CDP 直接写 file input 会返回 `-32000 Not allowed`（隐藏、改可见、换标准路径三种全被拒），带专用上传工具的连接器一次调用就成，所以「换一个连接器」是标准动作。判「做不到」之前先问是这条路做不到还是这件事做不到：工具返回 `Not allowed` 证明的是该工具的边界，宣告 external-blocker 之前先枚举同类能力的其它入口（2026-08-22 因没换工具就下结论，白停一天）。

ref 会过期：`find` 与上传/点击之间不插入任何会触发重渲染的操作，两步紧挨着做。用过重渲染前的旧 ref，落到了「Select an image」按钮上，冻死一个标签页。

## 三、发布：先过 checklist，再选日期

1. 到平台 Launch checklist，确认 Required 一栏 100%。
2. 没有「立刻发布」按钮：PH 是选上线日期，当天 00:01 PT 起跑满 24 小时，发布动作叫 Schedule。
3. 不选今天，除非当地时间还在凌晨（会砍掉已过去的窗口）。
4. 周二至周四流量最高但竞争最激烈；周末流量低但发布量少得多，自然排名容易进前列。没有推票资源就选周末。平台明令禁止 upvote 服务与刷票群，违者从首页移除，「增长顾问」用了禁术也算在你头上，这是账号存续问题。
5. 确认后回读 Launch status = `Scheduled`，记下产品页 URL 与倒计时；点了确认不等于排上了。

## 四、记账：发布前不入渠道表

产品页是平台域下的独立页面，比 README 那种全 nofollow 的锚点值钱，但发布前不写进 `free-channels.json`：那张表记活页面上观测到的链接，没发布就没有观测对象。上线后抓渲染后的产品页，实测 `rel` 再入账；不采信平台自己的 Dofollow 声明，也不因「一般都是 nofollow」跳过实测。

必须走浏览器，`curl` 一定失败：producthunt.com 对纯 HTTP 客户端一律 `403` + `cf-mitigated: challenge`（2026-08-24 实测，带完整 Chrome UA 请求 `/products/<slug>` 仍 403；`help.producthunt.com` 同样被挡）。用 OpenCLI 驱动真实 Chrome。

URL 形状（2026-08-24 实测）：

| 形状 | 是什么 |
|---|---|
| `/products/<slug>` | 产品页；不是老的 `/posts/<slug>`（老形状只剩发布编辑页 `/posts/<slug>/edit`） |
| `/r/p/<id>` | 外链跳转端点，不在产品页 DOM 里，只在 hydrate 的 Apollo store 的 `Post.shortenedUrl`；实测 `/r/p/1209555` → `https://toplify.app/?ref=producthunt` |

产品页上外链的实测形态：maker 自己的官网链接是直链，不走 `/r/p/`，形如 `https://<你的域名>/?ref=producthunt`，`rel="noreferrer noopener ugc"`，没有 `nofollow` 但有 `ugc`；评论区等外链才是 `rel="nofollow noopener noreferrer"`。入账按 `ugc` 记，别照抄「PH 全 nofollow」，也别当成 dofollow（`ugc` 与 `nofollow` 同为不传递权重的提示信号）。每次发布仍重测，PH 改过不止一次。`nofollow` 不等于零：算作提示信号与外链盘自然度的一部分，不当权重来源，也不当没有。

## 五、上线当天

平台给 Launch Day dashboard，全天回评论，这是唯一还能影响排名的合法动作。平台通常提供带追踪参数的分享链接（X / LinkedIn 各一条），发社交帖时保留追踪参数。可以分享，不能明着要票，也不冷启动私信轰炸。

## 六、同类平台实测记录

### `rel="noopener"` 不是 nofollow —— 高频误判，必须纠正

`rel="noopener"` 是纯安全属性（防 `window.opener` 攻击），完全不影响 PageRank 传递。只有 `nofollow`、`ugc`、`sponsored` 阻止权重传递；检查 `rel` 只关注这三个值，`noopener`、`noreferrer` 与 SEO 无关。2026-09-11 sub agent 因看到 `rel="noopener"` 就报 Fazier 和 Twelve Tools「等价于 nofollow」，实际是完全的 dofollow。

#### 6.1 BuiltByIndies（2026-09-11 实测）

【实测】单产品限制：一个账号同一时间只能有一个产品草稿，每次「Submit Product」覆盖上一个草稿；须先攒 10 Karma（或一次性付费 $9 premium）才能「launch」已提交的产品、腾出名额给下一个，launch 会消耗 Karma，按优先级逐个提交并提前规划节奏。
【实测】Karma：Complete Profile +5、Follow maker +2、Upvote product +2、Comment +2、Buildlog post +5；最低 10 分才能 launch。账号绑定社交链接（X、GitHub）有助触发 Profile 的 +5。
【实测】Free Launch 按周排队（如 Week 42 = 2026-10-12~10-18，实测时 Week 38–41 已满）；产品详情页提交后立刻公开可访问，但不出现在当周 Products 榜单，要等排到的那一周。

#### 6.2 BetaList（2026-09-10 实测）

【实测】免费提交后状态显示 Started，要付费（featuring $129 或更便宜的选项）才进 review / featuring 队列；免费提交理论上最终也可能被 review，但队列极长。账号走 Google OAuth；图片上传走 Rails Active Storage DirectUpload（直传云存储）。

#### 6.3 LaunchIgniter（2026-09-10 实测）

【实测】提交表单带简单算术 CAPTCHA（如「7-7=?」），易自动化；不需要登录；有 category 下拉（Video、AI 等）。

#### 6.4 Fazier —— DR 73，confirmed dofollow（2026-09-11 实测）

【实测】链接仅 `rel="noopener"`，没有 nofollow/ugc/sponsored，判定 dofollow；有免费档；要求 footer 挂 Fazier 徽章 SVG；Google 登录；URL `https://fazier.com/launches/<product-slug>`。

#### 6.5 Twelve Tools —— DR 81，confirmed dofollow（2026-09-11 实测）

【实测】链接仅 `rel="noopener"`，判定 dofollow；不需要登录；要求挂 Twelve Tools 徽章；URL `https://twelve.tools/<domain-slug>`。

#### 6.6 Product Hunt —— 页面结构补遗（2026-08-24 / 2026-09-11 实测）

Reviews tab 不是 Forum/launch thread：

| 路径 | 是什么 |
|---|---|
| `/products/<slug>/reviews` | 发布后的用户评分 tab；没有评分的产品显示「0 reviews」 |
| `/p/<slug>/<slug>` | Forum / launch thread；maker 本人的首条评论（置顶，标 "Maker"）在这里 |

复核 maker 评论别看错 tab，否则会把「0 reviews」误判成 maker 没发评论。
