# PageSpeed 与 seo-audit 判读

> 从 [`seo-box.md`](seo-box.md) 拆出：PageSpeed 网页版与 LHR 直抠、`seo-audit.mjs` 观察记录的分级判读。

### 一 · PageSpeed 网页版 → 补上闸门 6 缺的那一半

[`checklists.md`](checklists.md) 段 4 闸门 6 的判据是「实验室与现场数据都记录，不一致以现场为准」。Lighthouse 只给实验室数据，现场那一半没有工具，闸门会长期只过一半而表面全绿。

取数走网页版 `pagespeed.web.dev`，不走带 key 的 PSI API（2026-08-31 改）：零 key、零配额、零账号，且多给 CrUX 的样本量档位（「许多样本 / 少量样本」）和「智能体浏览」类别（API 都不返回）。

```bash
# 默认：驱动本机 Chrome 采数，出分后直接抠完整 Lighthouse LHR JSON 落盘（见下「LHR 直抠」）
node <rankup-skill-dir>/scripts/pagespeed.mjs collect <url> <url2> <url3> --strategy both

# 兜底：只出链接与读数清单，不采数。链接须在可见的浏览器标签页打开，
# 隐藏面板/无显示环境会卡在「Running analysis」永不出分；仅在没有 opencli 或 collect 持续报 tab-hidden 时用
node <rankup-skill-dir>/scripts/pagespeed.mjs plan <同样几个 url> --strategy both
```

必须知道的四条（2026-08-31 实测）：

1. **网页版只在标签页真的可见时才渲染得完。** 后台标签页（`document.visibilityState === "hidden"`）停在「Running analysis」，连测 4 轮、每轮 60–80 秒一次不出分；变可见后报告立刻从 179 个元素涨到 8559 个、分数出现。卡的是重报告渲染（后台拿不到 rAF/空闲回调）。伪造可见性无效：改写 `visibilityState`/`hidden`、把 rAF 垫成 `setTimeout`、补发 `visibilitychange` 都试过，节流在浏览器层。`collect` 默认 `--window dedicated` 专用窗口，扩展把会话标签设为该窗口活动标签，满足可见性且不抢用户前台窗口（依据 2026-10-04 另一进程在 dedicated 窗口跑 PSI 出结果的本机实测；跨环境、最小化、遮挡时未验证）。`--no-foreground` 是默认的兼容别名；仅显式 `--foreground` 才用 foreground 与 hidden 时的 activate 兜底（会抢前台，只在用户明确要求看着时用）。
2. **跑不出来 ≠ 没有数据。** `collect` 区分 `tab-hidden`（标签不可见）与 `budget-exhausted`（可见但没跑完，实测有站跑满 240 秒仍在跑）；两种都不许写成"性能没问题"或"没有数据"。
3. **现场数据缺失是正常形态。** 页面上「了解您的真实用户的体验」整块不出现，新站流量不够进 CrUX 就这样。记进 `baseline.md` 必须原样写「**现场无数据（CrUX 流量不足）— 不是 0，也不等于通过**」，留空会在下一轮被读成"查过了没问题"。
4. **读数时记作用域和样本量。** 网页版会标现场数据是「这个 URL」还是「整个源」及样本量档位，origin 级与 page 级不是一回事；同时记跑分环境行（Lighthouse 版本、节流档位），换环境的绝对值不可比。

不要直接调网页版内部接口：跑分请求走 `_/PagespeedUi/data/batchexecute`，参数混淆、没有契约、随时会变。

### LHR 直抠：collect 不再靠读文字（2026-09-12 起）

此前 `collect` 只采截图 + `document.body.innerText`，读不到折叠的「展开视图」明细（网络依赖关系树、逐文件表、旧版 JavaScript 的 polyfill 名、缓存 TTL、LCP 细分、第三方分解、非合成动画元素）。

【实测】pagespeed.web.dev 用官方 Lighthouse report renderer 渲染，完整 LHR JSON 挂在页面全局 `window.__LIGHTHOUSE_MOBILE_JSON__` / `window.__LIGHTHOUSE_DESKTOP_JSON__`，出分时就已就绪，`JSON.stringify` 即得，`audits` 下每条的 `details.items`（含 `subItems`）原样都在。移动端和桌面端是同一次分析里两个独立标签页，`collect` 按 `form_factor` 分两次单独打开；**gauges>0 的就绪信号不区分哪一端先渲染完，必须专等本次请求那一端自己的全局变量就绪**，只信 gauges 会把没就绪的那端读成 `undefined`（2026-09-12 踩过）。

每个 (URL × 端) 落文件：`<tag>.lhr.json`（原始 LHR）、`<tag>.summary.json`（结构化摘要：分数、四指标、LCP 细分、缓存 TTL、旧版 JS、依赖树、第三方分解、非合成动画、逐条 opportunity/diagnostic/insight、network-requests 前 20 条）、`<tag>.summary.md`（人读版，含 `subItems` 明细表）、`<url>.combined-summary.md`（`--strategy both` 时移动端/桌面端并排），外加截图/页面文本兜底。三级降级：a) 页面全局变量（默认，稳定）→ b) 报告工具栏「Save as JSON / Copy JSON」+ `opencli … clipboard`（未逐一测过所有报错分支）→ c) 展开所有「展开视图」读 innerText（`summary.md` 标 `source: "innerText-fallback"`，只保证人读）。

已知限制：全局变量名是前端实现细节，无公开契约，可能改名。经典审计 id（`uses-long-cache-ttl`/`legacy-javascript`/`network-dependency-tree`/`third-party-summary`/`render-blocking-resources`/`font-display`）在较新 Lighthouse 里并入「Insights」新命名（`cache-insight`/`legacy-javascript-insight`/`network-dependency-tree-insight`/`third-parties-insight`/`render-blocking-insight`/`font-display-insight`），脚本两种 id 都收，读 LHR 里实际存在的 id。**闸门 6 的证据落点是 `lhr.json` + `summary.md`**，不再要求人工截「展开视图」。

**Web 字体字节预算是闸门 6 的独立项**（【实测】多站复现）：慢 4G 下字体总字节直接吃 FCP/LCP。CJK 站用 Google Fonts 会按 `unicode-range` 拆上百个子集，总量可达 1MB 级；`font-display: swap`/`optional` 只解决绘制阻塞与位移，不省字节，`preload` 更会让字体抢在 HTML/JS 前占带宽。判据：CJK 站默认系统字体栈（不下载）；拉丁站自托管并子集化到实际用到的字符与字重，可变字体裁掉不用的轴，单站字体总量几十 KB 级；不 `preload` 首屏用不到的字重；改动前后看 PSI 网页版「第三方/资源分解」与「网络依赖树」的字体总字节，不只看 `font-display` 设没设对。

**装饰性字体两全法：品牌字体不必用分数换**（【实测】一站验证：PSI 分数与 LCP 不变，字体 40KB→12KB 子集，切换位移 0.02px）。CSS 里声明的 webfont 是 `VeryHigh` 优先级，Lantern 一律计入首绘依赖图（见下「Lantern 优先级模型」），`async`/`font-display`/`preload` 都改变不了。做法：
1. 首屏之前不声明：CSS 不写该 `@font-face`、不 `preload`；`window.load` + `requestIdleCallback` 后用 FontFace API 加载（`new FontFace(...).load()` → `document.fonts.add` → 给 `html` 加 `.font-ready`），只在 `.font-ready` 下切 `font-family`，Lighthouse 首屏依赖图里没有这个请求。
2. `pyftsubset` 按实际字符集与字重出 woff2，可变字体裁掉不用的轴，几十 KB 内。
3. 回退字体用 `size-adjust`/`ascent-override`/`descent-override`/`line-gap-override` 做度量匹配（fontaine/capsize），切换前后 `getBoundingClientRect()` 位移 ≤ 1px。
4. 用 `load` 事件触发，不挂在分析脚本的交互触发器上；关键 CSS 提取时确认 `.font-ready` 规则不在关键片段里。

适用于标题、标签、logo 文字等装饰性字体；正文字体仍按「CJK 系统字体栈 / 拉丁自托管子集 + optional」。验收：PSI `network-requests` 前 15 条无该字体、分数与 LCP 与改前一致、CLS ≤ 0.1，外加真实浏览器 3 秒后截图确认字体已切换。

**本地 Lighthouse 不能替代 PSI 网页版**（【实测】同一时刻本地 93–99 分而 PSI 57 分出现过，纯字节量问题在本地节流下不显形）：闸门 6 只认 PSI 网页版读数，本地只用于迭代定位。读报告顺序「第三方分解 / 网络依赖树」先于「渲染阻塞资源」：先看字节量再看阻塞关系，反了容易把字节问题误判成加载顺序问题。判据见 [`checklists.md`](checklists.md) 闸门 6，TTFB 判据与匿名页边缘缓存做法见 checklists 段 3 / 闸门 6。

**Lantern 优先级模型只裁 FCP 依赖图，不裁 LCP 依赖图**（【实测】多站对照、逐项 A/B；此前"降优先级能连带把 LCP 移出依赖图"的推论已被证伪）。PSI 移动端分数由 Lantern 模拟器给出，判断请求是否计入 FCP 依赖图只看请求优先级：`VeryHigh` 一律计入，`High` 且类型是 Script/Document 也计入；`async`/`defer`/`type="module"`/`rel="preload"`/`font-display` 本身不参与判定，只间接改变浏览器标的优先级。客户端入口 bundle、`modulepreload`（High+Script）、`rel="preload" as="style"` 的 CSS（VeryHigh）、未预加载的 webfont（默认 VeryHigh）都会进 FCP 依赖链。LCP 依赖图不看这些非图片请求的优先级，只看它们是否在实际绘制之前完成。给 `modulepreload`/入口脚本加 `fetchpriority="low"`（Cloudflare Worker 可用 HTMLRewriter）能把移动端 FCP 从约 2.4s 降到约 1.2s，但文字型 LCP 基本不变。真正影响 LCP 的是 hydration 相关请求有没有在首帧绘制之后才开始：边缘用 HTMLRewriter 先把 head 里的 `modulepreload` 与入口脚本标签整体移除，首帧渲染完成后原样插回触发加载，hydration、交互与 SSR 正文不受影响，实测移动端 LCP 从 3.8–4.7s 降到 1.9–2.4s；代价是挪到首帧之后的 hydration 长任务计入 TBT，桌面端 TBT 会单次波动，多测几次取中位数。字体加 `preload` 把优先级从 VeryHigh 降到 High、移出 FCP 依赖图，只对 FCP 成立。判据：PSI「LCP 细分」里 TTFB 很小而「元素渲染延迟」上千毫秒且看不到明显阻塞资源时，先查 hydration 脚本是否在首帧之前抢跑，不先改请求优先级；FCP 慢才查 VeryHigh/High 子资源清单。本地 Lighthouse 常复现不出（TTFB 慢使本地首绘早于这些请求完成），复现需把页面连同静态资源镜像到本机 `127.0.0.1`，让 TTFB 与线上边缘缓存同量级。

**入场动画会污染 LCP 与 Speed Index**（【实测】）：首屏内容用 `opacity: 0` 起始、靠 `animation-delay` 在 1–5 秒淡入时，Lighthouse trace 窗口从不交互，几乎每次在动画中途截到新的 LCP 候选（LCP 比 FCP 晚 1 秒以上、Speed Index 异常高，去掉动画的同模板页读数正常）。判据同闸门 6 D7：首屏内入场/循环动画 gate 到首次交互之后（`html.<class>` 一次性开关，不设定时兜底），或不用 `opacity` 做首屏内容的初始状态。

**文档体积超出 Lantern 初始拥塞窗口多算一跳 RTT**（【实测】）：约 14.6KB brotli 是 Lantern 模拟的初始拥塞窗口，依赖图只剩文档本身时 LCP 最后 0.2–0.5 秒差距通常对应文档超出的字节数。同文档内去重 SVG（`symbol`+`use`）对 brotli 体积几乎零收益，只有把内容整段移出文档（外部 sprite、异步加载的 CSS）才省字节；判据见 checklists.md 闸门 6 排查顺序最后一项。

**PSI 双峰多数是站点自身，不是平台抖动**（【实测】）：同时段测一个已知稳定的对照站，对照站稳定就说明抖动在自己站上；没有同时段对照站陪测，不得下"后端/平台抖动"的结论。

## seo-audit 判读指引（分级表从脚本迁来）

`scripts/seo-audit.mjs` 是纯机械工具：只输出观察记录 `{code, observed}`（存在与否、长度、计数、密度）和每页抓取结果（失败页带 `fetchError`），不自带 error/warning/info 分级与修复建议。原分级表在此，判读按站点上下文取舍（营销站缺 og:image 比工具站严重；单页应用多 h1 可能是组件库习惯而非事故）：

| code | 原分级 | 观察内容 | 常用判读 |
|---|---|---|---|
| NO_TITLE / NO_DESCRIPTION / NO_VIEWPORT / NO_H1 / NOINDEX | error | 标签缺失；robots 含 noindex | 一般必修；NOINDEX 若非灰度页即上线事故 |
| TITLE_LEN / DESC_LEN | warning | 长度在典型范围外（title 目安 10–60、desc 目安 50–160，字符数口径） | 超长被截断、过短浪费位；按 SERP 实际展示判断 |
| NO_CANONICAL / NO_LANG / NO_CHARSET / MULTIPLE_H1 / HEADING_SKIP / IMG_NO_ALT / NO_OG_TITLE / NO_OG_DESC / NO_OG_IMAGE | warning | 缺失或计数异常 | 多数应修；OG 三件套影响分享卡片而非排名 |
| NO_KEYWORDS / CANONICAL_MISMATCH / IMG_EMPTY_ALT / IMG_NO_DIMENSIONS / NO_TWITTER_CARD / NO_STRUCTURED | info | 存在性事实 | keywords 可忽略；CANONICAL_MISMATCH 要人工确认是否有意；IMG_NO_DIMENSIONS 关 CLS |
| fetchError | —— | 该页这次根本没看到 | 抓取失败 ≠ 页面没问题，修通抓取或换环境重跑，不许当通过 |

title 10–60 / desc 50–160 是 `seo-audit.mjs` 这一把尺（字符数口径，区间最宽，只筛明显异常）。另两把：`seo-webcafe.mjs string` 的 30–60 / 70–160（近似展示宽度）与 Ahrefs 的 110–160；三者对照与"说超长必须点名是哪把尺"的规矩见 [`seo-webcafe.md`](seo-webcafe.md)「`string` 的判读：三套 TDK 长度口径，别混着引」小节。

密度（unigrams/bigrams/trigrams）没有"正确值"，是给判读者看"这页在向搜索引擎强调什么"的证据，不做阈值判定。
