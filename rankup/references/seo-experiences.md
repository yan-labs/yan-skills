# SEO：经验库（验证过的判断）

> 渐进式加载：做判断前先查这里有没有现成结论。条目格式：结论 + 条件 + 【证据等级】（核实日期）。同一结论已有就更新旧条目，不另起一条。

> **已被新判据取代（2026-10-03）**：本篇及两份归档中的历史选词、立项裁决（KD 阈值、排序、权重、预算推导、量筛、旧采样裁决线）不再是现行规则；其余经验按各自证据边界读。当前顺序与两路裁决只见 [entry.md](playbooks/entry.md)，GT 测量见 [trends.md](trends.md)，问法链路见 [seo-geo.md](seo-geo.md)，逐问法 Google 核验见 [seo-serp.md](seo-serp.md)。

## 五、经验库(验证过的判断,带日期)

> 2026-08 及之后的条目。更早的见 [seo-experiences-2026-07.md](seo-experiences-2026-07.md)。

### 页面与文案

- **竞品标题会撒谎，判断"这个词要什么"看 DOM 不看 title**：SERP 前排标题带 Generator 的页面，实际 `canvas`/`form` 为 0，交付的是字体文件直链和样张。核验时抓 `canvas`/`form` 数量与所有 `<a>` 的 href，列出"它到底给了什么"再与自家页对比。【实测】（2026-08-01）
- **删功能要连描述它的文案一起清算**：移除 PNG 生成器后残留 20+ 条失实文案（title/H1、meta、chips、一条 FAQ 说反了）。按 title→h1→meta(description/og/twitter)→chips→how→uses→faq→cross-sell 逐层过，且跨全部语种（en 改完后 es/ar 仍各残留 4–5 条）；用脚本加载数据模块、正则扫出命中再按精确值替换。【实测】（2026-08-01）
- **`alt=""` 对无障碍正确、对图片 SEO 是零信号，按图片角色裁决**：导航里紧挨同名文字的小缩略图保持空 alt；底部推荐条等真实产品图是内容，必须有 alt。判据是"这张图是否携带文字之外的信息"。审计脚本按 (src, alt) 组合统计，只按 src 会漏同一文件在别处为空的情况。【实测】（2026-08-02）
- **第三方工具报"title 过长"量的是渲染后的完整 `<title>`（含品牌后缀）**：核查脚本量渲染结果，把后缀长度算进预算再倒推数据层上限。【实测】（2026-08-02）
- **外部工具判"不是 SSR"时先量 `<h1>` 在 HTML 里的字节偏移**：工具通常只读前若干 KB；它引用了 title/description 却说正文为空，就是截断不是 CSR。修法是内联样式外链、巨型菜单后移，不动渲染架构。【实测】（2026-08-02）
- **线条类图形在 16–26px 糊成噪点**：展示尺寸与图标尺寸按两个资产做（图标版加粗笔画），构建断言绑定各自使用位置。【经验】（2026-08-02）
- **「分发」挂在不可能成功的 CI job 之后 = 静默不发布**：桌面应用项目的 `deploy-web` 以 `workflow_run` 监听"构建成功"才触发，而前置工作流因缺签名 secrets 必然失败；Release、tag、资产都在，线上 appcast 停在旧版，无任何红灯。`deploy-web` 在缺 `CLOUDFLARE_API_TOKEN` 时跳过却仍绿。判据：发布最后一跳若以另一 job 成功为触发条件，先问该 job 在当前凭据下能否成功；不能就删耦合，由发布脚本显式触发并验证。凭据只在某台机器上（签名证书、Sparkle 私钥）时，删掉监听 tag 的 CI 发布路径，并在 workflow 头部写明发布在哪、恢复 CI 发版需补哪些 secrets；删完逐个核查全部 workflow 的触发器。【实测】（2026-08-02）
- **"发布是否到达用户"只认终端交付面**：Release 页、CI 状态、部署 API 200 都能在用户拿不到新版时全绿。证据只有一条：直接读用户端请求的 URL 并断言含本次版本/构建号（`curl appcast.xml | grep <build>`），再下载一次真实资产核对字节数。把轮询（20×15s，超时即红）和预检（工作区干净、在 master 且与 origin 同步、CHANGELOG 有本版段落、签名证书与私钥在、`gh` 已登录）写进发布脚本，文档只留"跑这条命令"。【实测】（2026-08-02）
- **影视/热点 IP 周边资产站是脉冲生意**：Google Trends 五年对照，大制作的「XX 壁纸」类词上映月见顶、次月腰斩、第三个月归零且长期为 0；续作留约 8% 残值；经典十年后基本无量；预告片阶段坑位已被 DR 54–91 的老站占满。只有"几天内能上线"和"已有域名权重"同时成立才碰，缺一否决。词面污染（IP 名同时是车型、消费品）不能算进收益。【实测】（2026-08-21）

### 前端与验收

- **`npm test` 只认 `# fail 0`**：`# tests N` 是总数不是通过数（曾 `# tests 102` 就提交，实际 `# pass 101 / # fail 1`：大范围替换吞掉了付费弹窗的 Stripe/Apple Pay/Google Pay 信任标识）；提交前显式 grep `# fail 0`。大段 `s[i:j]` 替换先确认结束锚点落在预期边界。【实测】（2026-08-01）
- **同一 CSS 规则在 style.css 与 mobile.css 各写一份时，改一份等于没改**：改任何视觉规则先 `grep -n "<属性>" public/assets/css/*.css src/**/*.astro` 数定义份数；验收断言落在构建产物（`grep -c "transition:max-height" dist/**/*.html` 应为 0），不落在"页面看起来对"。【实测】（2026-08-01）
- **浏览器预览面板的已知 quirk，别据此改产品代码**：①节流 rAF，回调不执行，`scrollTo({behavior:'smooth'})` 无效（功能逻辑别依赖帧调度：布局后测量用 `void el.offsetHeight`，"跳到某处"用瞬时滚动）；②`innerWidth` 报 0、媒体查询恒真、`getBoundingClientRect` 全 0，先量一个已知正确的线上同类元素做对照；③scrollY≠0 时截图为纯色帧（把目标元素临时 `position:fixed` 钉到视口顶再截）；整个 tab 合成器可能坏死（换新 tab）；原生 `loading=lazy` 可能不触发（`img.decode()` 强制加载）；④Radix Select 等浮层控件合成事件驱动不了，钉住元素反而破坏其定位：换验证路径，把控件最终影响的断言抽出来对真实编译产物或已上线姊妹页验证，报告写明哪条路径验了、哪条没验。【实测】（2026-08-01～08-02；2026-07-18、07-26）
- **字体是否生效不能拿通用族宽度当基准**：缺失字体回退到的是某个具体字体，宽度对比会假阳性。绘制前 `await Promise.all(families.map(f => document.fonts.load(size + ' ' + f)))`，用加载本身作保证。【实测】（2026-08-02）
- **下线价格档时，"当前价格必须出现"的守卫会报红，正解是把退役价格挪进"禁止出现"清单**：同一规则接着抓残留；做完往受检文件追加退役价格做负向验证；所有展示价格的页面都要进受检清单。【实测】（2026-08-02）
- **停售 = UI 移除 + 服务端拒绝**：服务端对退役档返 410 `pack_retired`（400 是"你写错了"，410 是"曾存在现已没了"），同时保留所有兑现路径（verify/consume/webhook/对账仍认旧 product id）。判据：停售改的是创建，不是兑现。浏览器缓存的旧 HTML 仍能点付款。【实测】（2026-08-02）
- **`backdrop-filter` 的 header 会俘获内部所有 `position: fixed` 弹层**：filter / backdrop-filter / transform 任一非 none 都使该元素成为 fixed 后代的包含块。沿弹层祖先链检查这三个属性，命中就把弹层移到 body 末尾；触发按钮留页头，两者靠全局函数联系。【实测】（2026-08-02）
- **`dir="ltr"` 只对真拉丁内容成立**：随语言变化的本地化日期用 `dir="auto"`（阿语 `toLocaleDateString('ar')` 裹 ltr 会把日期数字甩到句尾）。绝对定位关闭按钮用 `inset-inline-end`，标题配 `padding-inline-end` 让位，否则 RTL 下相撞。【实测】（2026-08-02）
- **幂等键按设备/用户聚合时，请求体不能带调用方特有参数**：订阅 Checkout 的 success URL 固定跳默认语言首页是幂等性的必然结果，不是疏忽（同键不同参 Stripe 拒第二个）；真正的回跳由客户端保存 returnPath 走回去。看到"明显该参数化却写死"的值，先搜它是否参与跨请求相等性契约。【实测】（2026-08-02）
- **埋点参数做双层白名单（参数名 + 值形）**：值形 `^[a-z0-9_-]{1,32}$`，不合规一律丢弃不截断；用委托监听器（`data-event`、`data-event-*`）把埋点写在 markup 上；注册监听前 `typeof window.addEventListener === "function"` 特性检测，分析失败必须静默。【经验】（2026-08-02）
- **工具页 0 转化在没有前置埋点时无法诊断**：加 `tool_engaged`（首次 pointerdown/keydown/touchstart，`once`+`passive`，每页最多一次），每个事件带 `surface`。GA4 自定义维度不追溯：先在后台注册维度，再上线发送该参数。【经验】（2026-08-02）

### 性能（LCP/CLS）

- **LCP 会被"后出现的更大元素"刷新**：hydration 后才挂的同意条/提示条若比任何正文都大，会把 LCP 往后拖一个渲染延迟（实测 LCP 比 FCP 晚 900ms；perf 97→99、LCP 2033→1573ms）。浏览器在首次交互时停止上报 LCP 候选，所以挂在首次交互之后的元素永不成为候选，实验室与真实用户一致。不要加"N 秒后兜底显示"定时器，它先于交互触发时问题原样回来，只在慢设备偶发，必须用断言守。【实测】（2026-08-17）
- **"首次交互后再显示"换 LCP 必须同时验 CLS**：CLS 统计整个页面生命周期，不在首次交互封板，须真触发一次交互读 `layout-shift` 条目（`position: fixed` 必要不充分，同层 `:has()` 驱动的兄弟内边距也会位移）。不构成 cloaking（闸门是有没有交互，不是 UA）；该元素不在预渲染 HTML，可索引内容零变化；法律义务插页（cookie 告知）有搜索引擎豁免。遗留约束：爬虫不交互，该元素里不得放需要被索引的内容。【实测】（2026-08-17）
- **性能结论以生产为准**：本地 preview 通常不压缩，Lighthouse 模拟节流按传输字节收费（HTML 本地 84KB、生产 brotli 12.5KB，FCP 被抬高约 1 秒）。本地只查相对回归。【实测】（2026-08-17）
- **"改了没生效"先怀疑读到旧缓存**：本地 preview 在内存缓存入口 HTML，重建后仍吐旧 chunk 哈希（比对页面引用的哈希文件名与产物目录，不一致就重起服务）；CDN 边缘返回改规则前的响应头（见 cloudflare-stack.md）。【实测】（2026-08-17）
- **懒加载对 LCP 无用的判据是 TBT 与 LCP 元素**：TBT 已为 0（占性能分 30%）且 LCP 元素是预渲染文字时，拆 JS 无分可拿。先归因 LCP 元素与四段耗时（TTFB / 资源加载延迟 / 资源加载 / 渲染延迟）再选手段。【实测】（2026-08-17）
- **压缩首屏大视频不等于提升移动端 Lighthouse 分**：首屏视频 13.2MB→2.4MB 后移动端性能分未变，卡点在 unused JS；压缩省的是真实带宽与起播等待，跑分要按 TBT/网络依赖树归因到 JS 减重（方法见 [段 3 D5](lifecycle/stage-3-build.md)）。【实测】（2026-11-13）

### Google 官方口径（2026-08-22 核实）

- **Google 不使用 `llms.txt`**，不需要为 AI 创建特殊文件，不影响可见性或排名（2026-06-15 文档更新明确注明）。robots.txt 里放 `LLMs-Txt:` 非标准指令会让 Lighthouse robots-txt 审计 0 分。对被 ChatGPT 引用也无收益证据（约 30 万域名检验，见 [seo-ai-search.md](seo-ai-search.md)）；成本低，闸门 1、4 仍按 [checklists.md](checklists.md) 要求它存在且与 sitemap 一致。【官方】
- **FAQ 富结果已下架**：2026-05-07 起不再展示，06 月从 GSC 工具移除，08 月从 API 移除。FAQPage 仍是有效 Schema.org 类型但不再带来 Google 可见性。"schema 让 LLM 引用率更高"无出处，降为【猜测】，且有反证（匹配对照里 ChatGPT 与随机不可分），见 [seo-ai-search.md](seo-ai-search.md)「FAQ Rich Results 下架」。不删已有 FAQ schema，不再为富结果新增。【官方】
- **Back Button Hijacking 是 spam 类型，2026-06-15 起执行**（Search Central Blog 2026-04 公告），可触发人工处罚，站主对第三方脚本注入的劫持同样负责。审计：从搜索结果进入→点后退→必须回到搜索结果；审计所有第三方脚本的 `history.pushState`。【官方】
- **Preferred Sources**：Google 自报用户选中某来源后点击该站约为原来的 2 倍（只限主动选中的用户，不是全站 CTR 翻倍）；04-30 全球推出，05-27 扩展到 AI Overviews 与 AI Mode；08-20 增加自定义引导按钮。自有受众（订阅、注册、回头客）直接影响搜索可见性。【官方】
- **Google 官方定论：AEO/GEO 就是 SEO**（2026-05-15 AI 优化指南）：不需为 AI 改写内容、切块、刷品牌提及；结构化数据不是 AI 引用前提；唯一差异化要求是"非大众化内容"（一手评测、原创数据、亲历经验才有引用价值）。仅指 Google AI 功能（AI 概览与 AI 模式）；ChatGPT 侧靠检索名次与标题匹配，见 [seo-geo.md](seo-geo.md) 步骤 5，不矛盾。【官方】
- **Discover 有独立算法**：2026-02 Discover Core Update 是首次独立核心更新；新信号 Topic Authority（持续发布优于追热点）、反 Clickbait（标题须兑现）、本地相关性；图片 1200px+ 宽并设 `max-image-preview:large`（实测 CTR 高 45%）。工具站受影响小，内容站须独立规划 Discover。【官方 + 实测】
- **Search Console 新增 Generative AI 效果报告**：2026-06-03 上线，08-31 起向所有网站推出；含 AI 功能中的曝光、页面、国家、设备、日期，暂无点击/CTR/查询词；另有 opt-out 开关且不影响传统有机排名。监控清单加入 AI 曝光基线。【官方】
- **Information Gain** 是 2026-03 Core Update 的观察焦点：内容页不能只是同类页的改写，要有独特切角（原创数据、一手测评、独特方法论）。【官方，因果为业内推断】
- **AI 引用 vs 排名**：AI 功能出现的查询中 Position 1 CTR 27%→11%（SISTRIX 2026-03）；零点击搜索 58.5%（SparkToro/Datos）；"被 AI 引用的品牌有机点击高 35%"（Digital Applied 2026-03）找不到方法与样本，仅作线索【未核实】。每轮规划同时回答"能排进前十吗"和"AI 会引用我吗"；后者在 ChatGPT 侧要重复采样，手动查一次不算，流程见 [seo-geo.md](seo-geo.md)。

### 多语言站架构参考（Apple 模型）

以下从 apple.com 实现提取（核验过 447+ 区域 sitemap、137 条 hreflang、URL 结构与前端检测脚本），适用任何多语言/多地区站。【实测，2026-08-23】

- **URL 用子目录，不用子域或独立域名**：集中域名权重、部署与 hreflang 管理简单。独立域名仅限法规强制（apple.com.cn 因 ICP 备案，`/cn/` 301 过去）。模式：根路径（默认语言）、`/{country}/`（jp、de）、`/{country}/{lang}/`（`hk/en/`，双语地区的非默认语言）、`/{country+lang}/`（chfr、befr）、`/{country}-{lang}/`（ae-ar，中东双语）；区域枢纽 `/la/`、`/lae/` 让多个小国共享一套页面，hreflang 里多个国家代码指向同一 URL。
- **`<html lang>` 与页面语言一致且带地区后缀**：`en-US`、`ja-JP`、`zh-TW`、`zh-HK`、`zh-CN` 是不同值，影响字体渲染与读屏语音；`og:locale`、自引用 canonical 与之对齐。多语言站每个语言路由动态设置，构建后断言全 dist 每个 HTML 的 `lang` 与所在目录 locale 一致，不一致 exit 1。
- **hreflang 每页输出完整语言替代列表**：含自引用、可跨域（zh-CN 指向 apple.com.cn）、可多对一；Apple 不用 `x-default`，我们自己做时加上，指向默认语言版本。部分语言版才有的子页只列实际存在的语言（见 07 归档 hreflang 条）。
- **绝不按 IP 自动跳转，只做建议**（硬规则）：Apple 对非美国 IP 照常展示美国英文，服务端按 IP 设 `geo` cookie，客户端脚本比对当前 locale，不匹配时在页面顶部注入横幅（地区下拉 + Continue + 关闭），关闭后 localStorage 记住。原因：爬虫出口多在美国，自动跳转会让所有语言版被当英文爬；VPN/出差用户被跳错且切不回；Google 官方建议不用 IP 调整语言。Worker 里用 `request.cf?.country` 写 `geo` cookie，不跳转。
- **中文市场按独立市场对待**：大陆（zh-CN）、台湾（zh-TW）、香港（zh-HK，双语：`/hk/` 繁中、`/hk/en/` 英文）、澳门（zh-MO）的货币、法律声明、客服电话、导航术语（技术支持 vs 支援服務）都不同。至少分简体与繁体两个独立 locale，各自做关键词研究和文案。
- **sitemap 按地区分文件**：Apple 每地区最多 `sitemap.xml`、`sitemap-image.xml`、`sitemap-video.xml`。小站至少做到所有语言版 URL 都在 sitemap 里，并在 sitemap 里用 `<xhtml:link rel="alternate" hreflang>` 与 HTML head 双保险。
- **页脚放地区/语言选择器**，链接到按洲分组的选择页（`apple.com/choose-country-region/`）；该页内链到所有语言版首页，本身有 SEO 价值。
- **robots.txt 对地区爬虫放行**：Apple 对 Baiduspider、HaoSouSpider、Sogou 单独设规则并 `Allow: /cn/`。确认各语言版对目标市场主流爬虫无误拦：Googlebot、Bingbot（Bing/Yahoo/DuckDuckGo）、Yeti（Naver）、Baiduspider/Sogou、YandexBot。
- **全面本地化而非翻译**：术语（colour）、货币价格、金融产品（US Apple Card vs UK Flexible Finance）、法律声明（UK FCA、大陆 ICP）、字体（日文 `SF-Pro-JP`、阿语 RTL 字体）、导航全翻译。与 [seo-workflow.md](seo-workflow.md)「落地映射」中"多语言不是翻译而是本地化"一致。

### SEO 审计三项实测（2026-11-13）

- **sitemap 只放可索引的规范页**：排掉分页和无独立搜索意图的分类列表页，261 条压到 81 条（方法见 [段 3 D10](lifecycle/stage-3-scaffold.md)）。【实测】
- **首页 H1 用通用大品类词**：承接整站品类定位，不与内页具体词抢排名（方法见 [段 4 B6](lifecycle/stage-4-prelaunch.md)）。【实测】
