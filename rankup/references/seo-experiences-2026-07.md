# SEO：经验库归档（2026-07）

> 渐进式加载：2026 年 7 月上半（07-17 ～ 07-21）的经验条目归档，格式同 [seo-experiences.md](seo-experiences.md)；07-21 后半 ～ 07-31 见 [`seo-experiences-2026-07-late.md`](seo-experiences-2026-07-late.md)。

> **已被新判据取代（2026-10-03）**：下文以 KD、体验分推断竞争或作选词、立项判断的部分仅作历史记录，不再裁决；其余按各自证据边界读。当前顺序与两路裁决只见 [entry.md](playbooks/entry.md)，问法链路见 [seo-geo.md](seo-geo.md)，Google 核验见 [seo-serp.md](seo-serp.md)。

### 选词与需求判断

- **GSC 查询表是最便宜的机会挖掘器**：可能已在为没写过的词排名（某工具站的功能词集群有曝光点击，页面上却没有该功能），每轮必看。前提是页面上已有可匹配文本，全新实体零曝光不含需求信息（见 late 归档 07-31 条）。【实测】（2026-07-17）
- **多语言音译强于官方名**：阿语查询里剧名的当地音译曝光高于官方译名，用户也用方言词表达品类。本地化要进 Suggest 验证当地拼写/方言，不只翻译。【实测】（2026-07-17）
- **意图不匹配的词别硬刚**：影视人物的实体商品组合词 SERP 全是交易平台的实物商品，工具站蹭 H1 即可，title 主槽给意图匹配的 template/generator。【实测】（2026-07-17）
- **语言版 go/no-go 要 Suggest + SERP 两票**：Suggest 无结果是弱信号，先确认查询来源成功，再结合 SERP 与其他需求证据复核；有结果只证需求存在，不证可赢（目标语言结果页可能被本土平台垄断，渠道错配）。顺序：核验来源 → 其他证据验需求 → SERP 盘面验可赢性 → 证据足够才开语言版。扩展到同机制的第二产品线前同样先用 Suggest 验证，同类主题≠同类需求。【经验】（2026-07-17→19 修订）
- **Suggest 出现"品牌+品类"组合 = 品牌已渗透该语言市场**：如 "<品类词> parody" 前长出 "<品牌名> <品类词> parody"、繁简两种写法都有。零成本必承接词，也是跨语言传播回声的免费探测器。【经验】（2026-07-18）
- **次级关键词用 H2 锚定在现有页，不必新建页**：难度低、量有限的长尾词，在已有排名页加一个 H2 section（正文 + CTA）。条件：母页已有一定权威，且新词意图与母页高度重合。【经验】（2026-07-18）
- **虚构结构化数据是 P0**：JSON-LD 里编造的 aggregateRating（4.8/1250，无评分功能）违反政策，盈利站有人工处罚风险，发现即删。【官方】（2026-07-17）
- **同一短语在 title 出现两次会被 Google 改写 SERP 标题**（Ahrefs "Page and SERP titles do not match"）：主词一次 + 差异化修饰词。【实测】（2026-07-17）
- **体验分是排名天花板**（哥飞 KD 给 SERP 占位者打停留/跳出分）：文案做满后守位靠产品，停留 33s 对竞品 4–6min 是脆弱占位者。历史记录，不再作选词裁决。【经验】（2026-07-17）
- **"流量突然归零"三步定性**：①GSC 人工处置措施 + 安全问题（双绿 = 非惩罚，断崖惩罚极少且必有通知）；②曝光是否与点击同步归零（同步归零 = 搜索需求本身消失，不是排名问题）；③查询表若几乎全是"品牌+子词"导航词，流量是站外传播后的回搜，退潮不是 SEO 事故，处方是通用词布局 + 再传播，不是修站。【实测】（2026-07-18）
- **GSC 效果报告读表用 `get_page_text`，不截图翻页**：把每页行数调大后一次返回整张查询/国家表（150 行），SPA DOM 里是纯文本可直接解析。【经验】（2026-07-18）
- **后台 agent 被进程重启杀死时工作区可能有未提交半成品**：恢复第一步 `git status` 验货（build + 验收产物质量），过关就主线程收尾，不盲目重派。【经验】（2026-07-17）
- **更名后旧名可能是 GSC 品牌词**：改名决策前查 GSC 查询表；清理正文里的旧名会误伤仍有需求的查询，改名页可留一句 legacy bridge（"曾经被称为 <旧名>"），量极少的旧名不必扩写。【经验】（2026-07-18）
- **程序化组合页矩阵的 GSC 病理与处方**：大量"已抓取-尚未编入索引"且已索引数持续下降时，先撤 sitemap（保守可逆，页面保留 index,follow），数周未消化再评估 noindex；hub 页留在 sitemap 的前提是 GSC 曝光验证了需求集群。缺乏独立搜索价值的分享落地页设 noindex，避免与内容页重复稀释索引，社交访问不受影响。【实测】（2026-07-18）

### 标题、描述与重复内容

- **meta description 110–160 字符是 Ahrefs 警告阈值**（三把尺里最严，"太短"也警告），CJK/阿语按字符数同样适用；`seo-audit.mjs`（50–160 字符数）与 `seo-webcafe.mjs string`（70–160 近似展示宽度）口径更宽，对照表与"说超长必须点名哪把尺"的规矩见 [`seo-webcafe.md`](seo-webcafe.md)。【实测】（2026-07-17）
- **title/desc 长度按"解码后码点"量，不量构建产物**：Astro 把属性里的 `"` 转 `&#34;`、`&`→`&amp;`，raw HTML 会比搜索引擎实际计数更长。核查脚本先 decode `&#\d+;`/`&#x..;`/`&quot;`/`&amp;` 再套区间。【实测】（2026-07-17）
- **模板 + 数据驱动批量页的 meta 长度断言按"最长数据组合"逐行算**：build 链加内容断言脚本镜像模板串对每行数据计算长度；同一脚本断言每个数据引用都解析得到记录（slug 查不到记录会让整块静默不渲染，页面残缺 40% 无人报错）。上线前负向测试确认断言真的 exit 1。【实测】（2026-07-20）
- **词密度超标用自然变体替换，不删内容**：精确短语在 title/H1/首段各一次 + FAQ 问句，其余用语义等价的自然变体。被 UI 控件文案稀释密度的根治法见 [seo-ssr.md](seo-ssr.md)「无关区块（价格表、推荐位）：SSR 只输出本页目标文案」；计数断言数据驱动，不硬编码数字，注释声称的 build 断言必须真实进管线并故意注坏验证会咬人。【实测】（2026-07-18）
- **React/JSX SSR 页面的文本断言先归一化空白**：JSX 在插值边界注入 `<!-- -->`，剥标签后出现双空格。顺序：剥 script → 剥标签 → `\s+`→单空格，再做 in/count 断言。【实测】（2026-07-20）
- **批量内容的事实错误集中在"边角层"**：核心实体内容被反复过目，错误聚集在辅助条目与次要 blurb（一轮全量核查 3 个错误全在边角，含人物出生年份张冠李戴）。越边角越要查，"人名+日期+数字"组合优先联网核证。【实测】（2026-07-20）
- **交互式 UI 的 i18n 完整性是 SEO 审计盲区**：下拉选项、badge、modal 按钮常被遗漏。数据接口为每个 UI 字符串建类型字段（含 option label），CSS 值保持跨 locale 常量，构建脚本断言每个 locale 的翻译键数等于接口字段数。【经验】（2026-07-18）
- **AI 拟真实物插图必须在 figcaption 或组件内可见标注 "Illustration"**（不是 alt-only 或注释）：装饰/信息图可不标；拟真实物图必须标；辨真假的教学图禁止用 AI（用真实照片）。E-E-A-T 看是否诚实展示来源，不看是否用 AI。【经验】（2026-07-19）
- **References 列表显示"实体名 — 来源机构全称"，不放裸 URL**：域名模式固定时用辅助函数自动生成标题，否则数据模型改 `{title, url}`。【经验】（2026-07-19）

### URL、hreflang、sitemap 与重定向

- **canonical 指向会重定向的 URL 形态 = 白写**：服务端把尾斜杠 307 到无斜杠而 canonical/内链/sitemap 全带斜杠，每次点击多一跳，canonical 可能被忽略。选定一种形态，用一个共享 normalize 函数守住 href/canonical/hreflang/sitemap 四处。【实测】（2026-07-17）
- **hreflang 按"页面所属 section"成簇，且只列实际存在的 locale**：多语言站子页 section（如 `/<lang>/logo-maker/`）的 hreflang 列本 section 的语言兄弟 + x-default，不复用首页那套。只有单语言版时，布局默认输出全站 hreflang 会指向一堆 404/301，安全解是关掉 hreflang 只留自引用 canonical；补齐后给布局加 `alternatePathSuffix`/`alternateLangs` prop，页面级声明自己存在于哪些 locale。构建后脚本扫全 dist 的 hreflang，每个 href 必须 resolve 到已构建文件。部分语言的 hreflang 指向 301/404，Google 会降权或忽略整组。【实测】（2026-07-17、07-18）
- **审计爬虫必须跟随同语言重定向**，否则尾斜杠 307 会把 BFS 掐死在种子页（第一版只爬到 69/284 页，结论全错）。按"页面语言 vs 链接目标语言"报违规，一轮揪出全部串语言链接（450 处）。【实测】（2026-07-17）
- **soft-404 检查**：对"该 404 的 URL"（未发布内容/删除页）curl 状态码，200 + 页面写着 404 即 soft-404。SSR 框架修法是 loader 里 `throw notFound()`，不在组件层兜底。【实测】（2026-07-17）
- **sitemap 必须由代码生成，手写必然漂移**（新页上线而 sitemap 未同步的发生率 100%；手写版 7 URL、自动版 17 URL，缺 10 页；本站 5 月手写副本被当垃圾清掉导致 404 两个月）。超过 5 页的站无例外。TanStack Start + CF Workers 无内置 sitemap：Node prebuild 脚本从路由数据源（如 signs.json）读全部 slug，生成静态 XML 放进 public/，随 vite build 成为 Worker 静态资产，不做运行时动态 sitemap；脚本与路由共享数据源。`lastmod` 不能用构建日期冒充，日期与 IndexNow 窗口按 [搜索平台日期纪律](search-platforms.md#无状态-lastmod-窗口与页面日期)。【实测】（2026-07-18、07-20）
- **@astrojs/sitemap**：只输出 index + chunk 双文件（协议合法）；小站建议 postbuild 扁平成单一 `/sitemap.xml`（复制 chunk → 删 index+chunk → 同步 robots.txt → 旧 URL 加 301）。CF Pages `_redirects` 只在路径不命中静态文件时生效，不删旧文件重定向永不触发。其 urlset 自带 `xmlns:image/video/news`，postbuild 注入 `<image:image>` 前先查重（重复 xmlns 属性是 XML 硬错误），且插在 `<url>` 块末尾（插在 `<loc>` 后严格校验器会拒）。【实测】（2026-07-18）
- **IndexNow 发布推送**：操作见 [搜索平台接入](search-platforms.md#12-indexnow)，验收见 [checklists.md 段 5](checklists.md)；自动发布以无状态 lastmod 窗口为准，首次推送与轮换仍全量。（2026-10-05 修订）
- **响应式 `srcset` 逐候选做资产门禁**：只查 `<img src>` 或抽测 390/1440px 会漏中间宽度候选（960w 缺失只在该档首屏破图）。构建校验从组件规格枚举每个实体的全部 800/960/1200 候选逐文件断言，线上 crawl 直接请求每个候选 URL。【实测】（2026-07-20）
- **Google SERP 缩略图需要页内真实 `<img>`**：canvas-only 的 7 语种工具站共用同一 og:image、页面 0 个 img，只有 1 个语种出缩略图。修复：页内可见 img（懒加载可）+ og 尺寸声明改真值 + og:image:alt + JSON-LD image + image-sitemap 条目。og/twitter 用 PNG（WhatsApp/FB 爬虫对 webp 不稳），页内/JSON-LD/sitemap 用 WebP（175KB→56KB）。机制层当天可断言，SERP 效果等 1–2 周重抓。【实测】（2026-07-18）

### 多语言站与客户端实现

- **双真源站的运行时包（SSR 数据文件 + 客户端运行时语言包两套文案真源）**：SSR 从数据文件渲染初始 HTML，客户端再用运行时包（如 lang-ar.js）覆盖 `data-i18n` 元素，只改 SSR 不改运行时包则水合后文案被还原；改任一语言文案先 grep 有没有第二层覆盖。运行时包缺失的键会保留 SSR 文案，新增键可只落 SSR。若某页 opt-out 运行时 JS 包，该页只剩 SSR 真源。**运行时包若含 `applyMetaFromPack` 之类逻辑，加载后会重写 title/desc/canonical 整个 head，Googlebot 索引的是包接管后的渲染层**：一切 SEO/密度断言必须加"无输入渲染后 DOM"检查（用 OpenCLI 读加载完成后的 DOM），head 改动双源同步，否则线上 SERP 用包里的旧 meta。【实测】（2026-07-17、07-18）
- **React #418 = SSR/客户端文本不一致，时间类内容是头号嫌犯**：Worker 在 UTC 渲染日期/月相，UTC+8 用户每天 0–8 点全量 mismatch。装饰性时间文案用 `suppressHydrationWarning`，功能性内容 mounted 后渲染。【实测】（2026-07-17）
- **RTL 页里固定拉丁内容会被 bidi 重排**：画布设 `ctx.direction="ltr"`、HTML 片段加 `direction:ltr`。设在绘制函数顶部时对 LTR 页是 no-op，阿语文本仍正确整形，导出换临时画布调同一函数时同时覆盖预览与导出。预览画布在 RTL DOM 内会中招，detached 导出画布常不受影响，预览与导出分别验证。【实测】（2026-07-17）
- **Canvas 文本不会触发 web 字体下载**：只在画布用到的字体会一直用 fallback。换预设/字体后 `document.fonts.load('bold 54px "X"').then(重绘)` 再绘，否则导出 PNG 烤进 fallback。小语种字体只在该 locale 页 `<link>`；全局下拉里的小语种字体在 change 事件里按 family 注入（link id 去重 + onload 后重绘），localStorage restore 后补一次同样检查。【实测】（2026-07-17）
- **跨工具 carry 状态按目的地的字面量约定归一化**：A 端多词字体带 CSS 引号 `'"Dancing Script"'`，B 端裸名，直接透传匹配不到 option，carry 前剥引号；颜色只带用户主动选的非默认值（A 端默认色可能等于 B 端背景色，内容隐形）。目的地 `select.value=未知值` 是 no-op，option 空间自然过滤非法值。【实测】（2026-07-17）
- **体验层做"预设 = 参数集"，不建平行状态**：模板画廊/一键随机在既有可序列化表单状态上 applyDefaults，缺的样式维度补成一等参数，默认渲染逐字节不变；缩略图用 CSS mock，不渲染多个 canvas。停留时长是排名天花板时是最低风险加分项。【经验】（2026-07-17）
- **工具站加子页时支付回跳链三件套同步审**：①checkout 后端 returnPath 若是单段正则 `^\/[a-z-]*\/?$`，子页购买后静默跳回首页，放宽用 `^\/(?!\/)[a-z0-9-]+(?:\/[a-z0-9-]+)*\/?$` + 长度帽；②locale 解析读首段 `split("/").filter(Boolean)[0]`，不剥全部斜杠；③不载全站 i18n 的页用内联 shim 只带所需键，`JSON.stringify().replace(/</g,"\\u003c")` 防 `</script` 逃逸，`if(!window.X)` 防覆写。【实测】（2026-07-19）
- **Web Share 文件分享**：`navigator.share({files:[File]})` 需 `navigator.canShare({files})` 门控 + secure context + 用户手势内调用；File 必须同步构建（`canvas.toDataURL()`→base64→`new File`），不用异步 `toBlob`（iOS Safari 抛 NotAllowedError）。降级 `https://wa.me/?text=<encodeURIComponent(文案+页URL)>`。带水印（站 URL）导出 = 免费分发。用 OpenCLI 驱动用户 Chrome 验证降级链路，OS 分享面板与 WhatsApp 交接如实说明验了什么。【实测】（2026-07-17）

### Cloudflare 与部署

- **Bot Fight Mode 是三重 SEO 税**：挑战脚本占主线程约 2.5s（TBT 爆表）、带 deprecated API 警告（拉低 Best Practices）、403 掉 Bing IndexNow 的 key 验证抓取（失败有约 24h 缓存，撤掉挑战后延时重推）。wrangler OAuth 无 bot_management scope，只能 dashboard 或专建 API token（Zone→Bot Management→Edit）。Bot Fight Mode 与「JS 检测」是两个独立开关，只关 BFM 注入照旧；验证标准是 curl 首页 grep `challenge-platform` 归零（关 BFM 后 12 分钟仍在，关 JS 检测后秒消）。【实测】（2026-07-17）
- **Email Obfuscation 是全站死链制造机**：页面有明文邮箱时 CF 边缘换成 `/cdn-cgi/l/email-protection#<hex>`，不执行 JS 的审计爬虫（Ahrefs）当 404 内链（3,488 页各报一条）。修法：邮箱拆 span + JS 拼装，或 `<!--email_off-->`/关 Scrape Shield。本地构建产物扫不出，线上 curl grep `email-protection` 才算验证；审计报告先对照"爬取日期 vs 最近部署日期"。【实测】（2026-07-18）
- **`_headers` 合并语义**：所有命中规则 MERGE（非最专一优先），同名 header 值串联成矛盾垃圾（`no-store,...,immutable` 浏览器按 no-store 解）；修法是更专一块里 `! Cache-Control` 先摘再设。根级扩展 glob、depth-1 文件夹 glob、`/sitemap*.xml` 正常；`/assets/*`（二级子目录文件）的 detach 生效、set 永不落地，最终落 Pages 静态默认 `public, max-age=14400, must-revalidate`，原因未明（字节已排除）。验收只能 curl 实测并认 `cf-cache-status: MISS`（HIT 是旧部署边缘残留，加 `?cb=` 绕缓存键）。修缓存头必须重估每类资产年限（无哈希直连 JS 短缓存，哈希 `/_astro/*` 才配 immutable；同 URL 换图字节被 immutable 挡住，换封面改文件名）。【实测】（2026-07-18）
- **Pages 构建成功的无 dashboard 验证**：`npx wrangler pages deployment list --project-name=<name>` 出现新 commit 的 Production 行即成功（失败构建不产生部署行，老部署继续服务不能证明新构建没挂）；未装 GitHub 集成的 repo，`commits/<sha>/status` 恒 pending 不可依赖。改动只含 build 脚本/注释时线上字节不变，这是唯一客观信号。【实测】（2026-07-18）
- **Pages Functions 取访客国**：`request.headers.get("CF-IPCountry")` 优先、`request.cf?.country` 兜底；生产两者相等且 header 不可伪造，但 `wrangler pages dev` 本地 `request.cf.country` 是 mock 值，header 优先才能本地发 `-H "CF-IPCountry: ID"` 测通地区分支。【实测】（2026-07-17）
- **Workers Custom Domain 与旧根域 A/AAAA 冲突**：报 `100117 Hostname already has externally managed DNS records` 时，`custom_domain:true` 与 Wrangler 覆盖参数都不会删外部管理的同名 A/AAAA/CNAME。先列该 hostname 全部记录，确认旧源站确已失效，只删冲突的 IP/CNAME，保留 TXT/MX/验证记录；重跑部署后 CF 建立只读代理 Worker DNS 与证书。验收同时查 Custom Domain API、HTTPS 实际响应、canonical、sitemap，Worker upload 成功不等于域名上线。【实测】（2026-07-21）
- **仓库结构迁移后必查静态资产**：monorepo 化把 `public/` 留在旧根，vite 只认 app 内 `public/`，favicon/og-image/插图 404 静默上线数日。迁移后跑线上首页控制台错误 + curl favicon/og-image。【实测】（2026-07-17）
- **LCP 图被 `loading="lazy"` 拖死是首号性能反模式**：lazy 让预载扫描器跳过且 Chrome 按 Low priority 取图，Load Delay 占 LCP 48–55%（LCP 6.3s→3.4s）。修法三件套：img 加 `loading="eager" fetchPriority="high"`（共享图组件开 opt-in priority prop）+ 路由 head 加 `<link rel="preload" as="image" fetchpriority="high">`；首页修完扫其余模板页，动态路由 preload 用 `params.slug` 拼 href。验证看机制不看分数：LH JSON `network-requests` 里图 priority 为 High、`lcp-lazy-loaded` 审计过；修完 LCP≈FCP 说明图已退出瓶颈。TanStack Start 会把 head link 输出两份，浏览器对同 URL preload 去重，无害。部署后首个 curl 可能撞旧边缘字节，用 etag/content-length 比对 + retry 再下结论。【实测】（2026-07-18）
- **WebP 重压缩**：风格化插图（水彩/软渐变）700px q78 约为 800px q72 的 55% 体积（同 PSNR ~41.9dB）；按"最大 CSS 渲染尺寸×1.5～2"定目标宽，`cwebp -m 6`；57 张整批 −54%（PSNR 36.4–42.3dB），只抽 PSNR 最低 3 张 + 旗舰页 1 张目检（真实照片才需逐张目检）。PNG 插画用 pngquant(256色)+oxipng 优于 ImageMagick；OG 用 png 压不到 100KB 时保留原质量；全幅 hero（fill 渲染）只能重编码不能按"渲染宽×2"缩尺寸；给压缩 agent 的 brief 里"已验证的渲染尺寸"也要复核（两处"事实"是错的）。【实测】（2026-07-18）
- **WCAG 对比度修复三分法**：装饰性字形加 `aria-hidden`（直接退出审计）> 给信息性小字专设深色 token（4.5:1）> 全局加深色阶（最后手段，压扁层级）。mounted-gated 客户端页的 h1 放进 skeleton，否则 SSR 无标题。【经验】（2026-07-17）
- **静态代码审计的"定罪"须构建产物/运行时复核后才修**：audit agent 从布局层 script 门控推断"子页付费墙死"，但组件自带无条件内联 `<script src=payments.js>`，dist grep + Node 实际执行当场证伪；任何 SUSPECT 裁决，修复者第一步是复现（dist grep/无头点击），复现不了按误报回销。【实测】（2026-07-19）

### 支付

- **Stripe 本地币展示决策树**（hosted Checkout）：首选 Adaptive Pricing（后台一个开关、零代码，Stripe 维护汇率与本地支付方式；账户级设置，代理只出指令不擅动）；代码侧替代是按国发 inline `price_data`（自担汇率、硬编码金额）。**IDR 在 Stripe 是 2 位小数币种**（不在 zero-decimal 名单），Rp 30.000 = `unit_amount:3_000_000`，用 test-mode 会话开 hosted 页看渲染（"IDR 30,000.00"）核实。发货/积分逻辑只要 keyed off session `metadata`（不读金额）就币种无关，换多币种方案前先核这条。【实测】（2026-07-17）
- **退役旧 Stripe Checkout 不能按价格或 metadata 形状批量 expire**：共享账户里无命名空间的历史会话须同时核验 return host、client/device identity、完整且无后续分页的单 line item、quantity、currency 与金额、商品名、recurring `interval=month + interval_count=1`；dry-run 只给聚合 count + digest，每次确认最多处理字典序一个候选，网络不确定后重新 dry-run。实证先拦下 `line_items.has_more`、双月 cadence、多候选 partial-failure 三类误杀风险，再逐笔处理 21 条 legacy open。【实测】（2026-07-19）

### 外链与目录

- **目录宣传不是链接属性证据**：可见 listing 与可传递权重的外链是不同事实；提交后打开最终公开页核对目标 URL、重定向形态和 `rel`（实证页面即时上线但出站链接 `nofollow`）。记录拆成"已提交 / 已上线 / follow 或 nofollow / 已收录或带来 referral"，不用 DR 宣传替代核验。【实测】（2026-07-21）
- **批量目录的 success keyword 只产出待复核候选**：通用确认词会读到表单说明或营销文案而误报成功（有页面写"review your submission"同时报 `Tool's Name is empty`；有"确认页"还停在选择免费/付费方案）。逐条核对结果 URL、错误提示、下一步按钮、邮件/审核门槛，状态落为"确认提交 / 待验证 / 校验失败 / 未提交"。【实测】（2026-07-21）
