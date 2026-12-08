# opencli Skill 改为 ego 优先：全量盘点、能力对照、登录态实测与迁移方案

> 实测环境：Mac Mini（Darwin 27.3.0）· `ego lite 0.6.4.31`（Chromium `158.0.8127.89` / 内置 Node `v26.13.0` / `ego-browser` skill 指南 `v2.2.1`）· `opencli 2.0.3-yan.1`（Chrome 扩展 `1.7.2`，`doctor` 全绿）· 仓库 `/Users/yan/PROJECT/kcsx/macmini/yan-skills`（只读盘点，未改动任何仓库文件或 git 状态）。

---

## 结论

完成（只读设计与盘点；6 个站点中 5 个已完成实测，`dash.3ue.co` 因 fleet 单 `zitie-xcheck` 全程运行中按硬约束跳过并记录原因）。

**一句话定论：当前不能一次性全面切到 ego，需按「无登录态立切 → 自有登录态随登录迁入分批切 → 3 类硬能力长期留 opencli」三段推进**；其中 **依赖 Chrome 扩展注入面板（AITDK）、调用 OpenCLI 站点 Adapter（`google search` / `reddit search` / `chatgpt ask`）、以及 OpenCLI 自身守护进程/Chrome 原生窗口运维** 这 3 类能力必须长期留 opencli，**共享账号配额站（`dash.3ue.co` / Semrush / Similarweb）**在完成单边账号切换与跨后端 OS 锁统一前也必须留在 opencli。

### 许愿目标指标、基线实测与终局目标

| 指标 | 量法 | 当前基线（2026-12-08 Mini 实测） | 阶段终局目标 |
|---|---|---|---|
| **ego 业务脚本覆盖率** | 走 ego 后端的脚本数 / 全仓实际调 opencli 脚本总数（100 个） | **0 / 100（0%）**（仅 `opencli/scripts/ego/` 2 个独立自检脚本用 ego） | 批 1 无登录/公开页 **28/100（28%）**；批 2-3 登录态迁入后 **76–88/100**；永久留 opencli **12/100（12%）** |
| **CLI 编排往返开销** | 空命令冷启动 + 3 步复合操作（`open+wait+eval`）进程启动耗时 | `ego-browser nodejs` 单次空跑 **213ms**；`opencli browser sessions` **325ms**；opencli 2.0 移除了 `batch`，3 步需 3 次进程启动（~1000ms） | 推荐方案 B 在 ego 单进程内执行复合批处理，3 步仅 1 次启动（**~213ms，编排开销降 ~78%**） |
| **Mini ego 登录态就绪率** | 6 个核心站首页只读探测已登录数 | **0 / 5 已登录**（`dash.3ue.co` 因 `zitie-xcheck` 持续运行 106m+ 未测） | 自有账号站 **5 / 5** 迁入 ego 并通过 `ensure-login` 自动验证；共享面板单边切换（不双活） |
| **`opencli-core.mjs` 双副本一致性** | `node --test backlink/tests/vendored-core-sync.test.mjs` | **失败（3 pass / 2 fail）**：9 个导出已分叉 + 1 个未登记，`backlink` 仍停留在 1.x `batch` 与 5 档 windowMode | **100% 通过（0 漂移）**，且两份共用同一双后端内核 |
| **焦点打扰 & 标签页残留** | 运行前后前台应用变化次数 & 结束后残留 Agent TaskSpace 数 | ego 经 `ensure-ego.sh` 实测不抢前台、本单 2 轮实测结束后残留 TaskSpace **0** 个 | **0 次抢前台、0 个孤儿空间** |

### 问题定义疑点（审方案先指出的 3 个隐含前提偏差）

1. **问题定义疑点 1：只改 `opencli-core.mjs` 拦不住 53% 的脚本**——全仓 100 个实际调 opencli 的脚本中，**`rankup` 有 52/53 个根本不 import `opencli-core.mjs`**，而是各自直调 `spawnSync('opencli', ...)` / `execFileSync` / bash，甚至仍有 **29 个脚本写着 1.x 位置参数语法** `opencli browser <session> ...`（且 `agent-fleet/bin/chatgpt-web-ask.mjs` 仍调 2.0 已废弃的 `opencli browser sessions -f json`）。同时 `backlink/scripts/opencli-core.mjs` 已与 `opencli/scripts/opencli-core.mjs` 严重漂移（9 个导出不一致）。因此设计不能只改规范版 `opencli-core.mjs`，必须同步解决 vendored 副本收口，并为 `rankup` 的 4 个高杠杆公共入口（`_chatgpt_web.mjs`、`webcafe-transport.mjs`、`demand/_lib.mjs`、新增公共 GSC/GA4/Bing driver）提供统一切换层。
2. **问题定义疑点 2：当前真正挡住「ego 优先」的不是 ego API 缺口，而是「Mini ego 里 0 个站已登录 + `ego-browser import list` 扫不到 Chrome Profile」**——实测 `~/Library/Application Support/Google/Chrome/Local State` 里明明有 `Default` 和 `Profile 2`（后者装着 AITDK、OpenCLI 1.7.2 等工作扩展与登录态），但 `ego-browser import list` 返回 `profiles: []`。不先打通登录态自动化迁入，把登录态脚本切到 ego 只会全线撞墙或静默吐出访客降级数据。
3. **问题定义疑点 3：共享账号（`dash.3ue.co` / Semrush / Similarweb）绝不能「Chrome 与 ego 双活」**——两者各自独立进程，OpenCLI daemon 的同名会话串行锁完全管不住 ego 的 TaskSpace；双边同时打开同一共享账号会直接触发顶号或 3 标签页同时 load 降级。迁移共享账号站必须是「OS 级文件锁先统一 + 单边整组切换」，不能做成「部分脚本走 ego、部分回退 Chrome」。

---

## 一、全量盘点：yan-skills 所有调用 opencli 的脚本与文档

### 1.1 总览统计（实测全仓扫描）

扫描范围：`/Users/yan/PROJECT/kcsx/macmini/yan-skills`（排除 `.git`、`.worktrees`、`node_modules`、`__pycache__`、`.rankup`）。

| 类别 | 数量 | 说明 |
|---|---:|---|
| **实际调用 opencli / 驱动浏览器的脚本** | **100** | `opencli` 15 · `backlink` 31 · `rankup` 53 · `agent-fleet` 1 |
| 仅借用 `opencli-core.mjs` 工具函数或仅注释提及的脚本 | 21 | 如 `backlink` 13 个仅引 `helpGuard`/`parseFlags`/`printJson` 的数据处理脚本、`rankup` 7 个纯 HTTP/注释提及脚本（如 `serp-query.mjs`、`ads-transparency.mjs`、`gplay-charts.mjs`、`new-launches.mjs`、`site-network.mjs`、`sitemap-diff.mjs`、`aitdk-triage.mjs`）、`scripts/check-help.mjs`——**不触碰浏览器，无需迁移** |
| 测试文件（`tests/`） | 35 | `opencli` 4 · `backlink` 21 · `rankup` 10 |
| 文档与配置（`.md` / `.json`） | 102 | `rankup` 49 · `backlink` 22 · `opencli` 16 · `platforms` 6 · `blog` 3 · `agent-fleet` 2 · `autopilot` 2 · 根目录 2 |

按调用方式分布（100 个实际脚本）：
- 走 `opencli-core.mjs`（含 `backlink` vendored 副本与 `lib-tools-share`）：**37 个**（`opencli` 5 + `backlink` 30 + `rankup/sitedata.mjs` 1 + `rankup/payment-referrers.mjs` 1）
- 底层基础设施脚本：**9 个**（`opencli` 8 + `backlink/scripts/opencli-core.mjs` 1）
- 经 `_chatgpt_web.mjs` / `webcafe-transport.mjs` 公共层直调 CLI：**5 个**
- 各自直调 `opencli` CLI / bash：**49 个**（几乎全部在 `rankup`）
- 其中仍含 1.x 位置参数语法 `opencli browser <session> ...` 的历史脚本：**29 个**

---

### 1.2 分 Skill 脚本盘点表（100 个实际调用 opencli 的脚本）

> 迁移去向缩写：**E1**=可立即切 ego（无登录/公开页/验收）；**E2**=迁入自有登录态后切 ego；**E3**=共享账号单边整组切换（须先统一 OS 锁并停 Chrome 端）；**O-KEEP**=长期留 opencli（扩展/Adapter/opencli 运维）。

#### A. `opencli` Skill（15 个）

| # | 脚本路径 | 调用通道 | 用到的 opencli 能力 | 依赖登录态 | 目标站点 | 迁移去向 |
|---|---|---|---|---|---|---|
| 1 | `opencli/scripts/opencli-core.mjs` | 底层设施 | 会话名/配额锁/sessions、窗口(`dedicated`/`background`/`foreground`)、eval/跨源iframe、extract、截图、可信输入、state/find、dialog、下载、顺序编排 | 底层设施 | 通用 | **双后端核心** |
| 2 | `opencli/scripts/session.sh` | 底层设施 | 会话名(`oc_session`/`oc_session_for`/`oc_guard_session`)、配额固定名 | 底层设施 | 通用 | **双后端共用** |
| 3 | `opencli/scripts/pressure.mjs` | 底层设施 | `sessions` 列举、配额站计数、`$TMPDIR` tools-share 锁体检 | 底层设施 | Semrush/Similarweb | **双后端共用**（加查 ego `listTaskSpaces`） |
| 4 | `opencli/scripts/access-report.mjs` | 底层设施 | 读 `site-access.jsonl` 日志分析（不碰浏览器） | 底层设施 | 通用 | **双后端共用**（加 `backend` 列） |
| 5 | `opencli/scripts/receiver.mjs` | 底层设施 | 本地 HTTP `127.0.0.1` 接收端（不直接调 opencli） | 底层设施 | 通用 | **双后端共用**（ego 也可 `page.fetch` 或 `download.saveAs`） |
| 6 | `opencli/scripts/cdp.mjs` | 底层设施 | 直发 CDP（`Emulation.*`/`Input.*`）、依赖 opencli `Page` 内部类 | 底层设施 | 通用 | **双后端封装**（ego 原生 `page.cdp`） |
| 7 | `opencli/scripts/daemon-restart-safe.mjs` | 底层设施 | `daemon restart`、`doctor`、`sessions`、唤醒 Chrome SW | 底层设施 | 本机 Chrome | **O-KEEP** |
| 8 | `opencli/scripts/orphan-windows.mjs` | 底层设施 | `sessions`、`chrome call windows.getAll` | 底层设施 | 本机 Chrome | **O-KEEP** |
| 9 | `opencli/scripts/accept.mjs` | core + CLI | 会话名、`dedicated`、eval、截图、viewport/CDP、console | 否（或视被测站） | 任意被测站 | **E1**（ego 原生视口+console 完胜） |
| 10 | `opencli/scripts/live-check.mjs` | 直调 CLI | 会话名、`dedicated`、eval、截图、viewport/CDP、click、console | 否（本地 fixture） | `127.0.0.1` | **O-KEEP**（测 opencli 自身；ego 已有 `ego/probe.sh`） |
| 11 | `opencli/scripts/clash-leak-check.mjs` | core + CLI | 会话名、`dedicated`、eval | 否 | `browserleaks.com` | **E1** |
| 12 | `opencli/scripts/google-region-check.mjs` | core | 会话名、`openAndEval`、close | 否 | `www.google.com`, `ipinfo.io` | **E1** |
| 13 | `opencli/scripts/appfigures.mjs` | core | 会话名、`dedicated`、`openAndExtract`、close | 可选（概览公开；关键词表需登录） | `app.appfigures.com` | **E1/E2** |
| 14 | `opencli/scripts/webcafe-ensure-login.mjs` | core + CLI | 会话名、`dedicated`、eval、`wait text`、Google SSO 自动点 | **是** | `new.web.cafe` | **E2**（改造成 ego 通用 ensure-login 模板） |
| 15 | `opencli/scripts/x-research.mjs` | core | 会话名、`dedicated`、batch、eval、scroll（`read` 走免费 FxTwitter API） | 可选（`search` 需登录；`read` 免登） | `x.com`, `api.fxtwitter.com` | **E2** |

#### B. `backlink` Skill（31 个）

> 注：除 `opencli-core.mjs` 本身外，其余 30 个全部通过 vendored `backlink/scripts/opencli-core.mjs` 调用。

| # | 脚本路径 | 用到的 opencli 能力 | 依赖登录态 | 目标站点 | 迁移去向 |
|---|---|---|---|---|---|
| 1 | `backlink/scripts/opencli-core.mjs` | vendored 核心副本（当前落后于规范版 9 个导出） | 底层设施 | 通用 | **与规范版同步合并** |
| 2 | `backlink/scripts/health.mjs` | `opencli doctor` 检查浏览器桥健康 | 底层设施 | 本机 Chrome | **双后端扩展**（先查 ego 再查 opencli） |
| 3 | `backlink/scripts/lib-automation-window.mjs` | `sessions`、`dedicated`/`isolated`/虚拟屏 JXA+AppleScript 移窗 | 底层设施 | 本机 Chrome | **O-KEEP**（ego 后台隐藏不需虚拟屏） |
| 4 | `backlink/scripts/lib-evidence-scene.mjs` | `dedicated`、eval、截图（取证公共库） | 视调用方 | 通用 | **E1**（随 core 自动切换） |
| 5 | `backlink/scripts/lib-tools-share.mjs` | 配额固定会话 + OS `mkdir` 锁、窗口模式、eval、节点切换、`__gmitm` 直连 | **是（共享账号）** | `dash.<TOOLS_SHARE_DOMAIN>`, `sem.*`, `sim.*` | **E3**（先留 opencli，单边切） |
| 6 | `backlink/scripts/lib-similarweb.mjs` | 窗口归一化、fill 辅助 | **是（共享账号）** | `sim.<TOOLS_SHARE_DOMAIN>` | **E3** |
| 7 | `backlink/scripts/tools-share-open.mjs` | `resolveSession`、调 `lib-tools-share` 启动面板 | **是（共享账号）** | `dash.*` / `sem.*` / `sim.*` | **E3** |
| 8 | `backlink/scripts/tools-share-node.mjs` | 会话+锁、`dedicated`、eval 切面板节点 | **是（共享账号）** | `dash.<TOOLS_SHARE_DOMAIN>` | **E3** |
| 9 | `backlink/scripts/tools-share-evidence.mjs` | `resolveSession`、`dedicated`、eval、`network`、`state`、截图 | **是（共享账号）** | `sem.*` / `sim.*` | **E3**（需单进程 CDP network） |
| 10 | `backlink/scripts/semrush-overview.mjs` | `resolveSession`、虚拟屏、eval、`network --raw`、scroll、截图 | **是（共享账号）** | `sem.<TOOLS_SHARE_DOMAIN>` | **E3**（需单进程 CDP network） |
| 11 | `backlink/scripts/semrush-batch.mjs` | `resolveSession`、`dedicated`、eval、截图、顺序批量 | **是（共享账号）** | `sem.<TOOLS_SHARE_DOMAIN>` | **E3** |
| 12 | `backlink/scripts/semrush-keyword.mjs` | `resolveSession`、虚拟屏、eval、截图 | **是（共享账号）** | `sem.<TOOLS_SHARE_DOMAIN>` | **E3** |
| 13 | `backlink/scripts/semrush-report.mjs` | `resolveSession`、虚拟屏、eval、click、截图 | **是（共享账号）** | `sem.<TOOLS_SHARE_DOMAIN>` | **E3** |
| 14 | `backlink/scripts/semrush-traffic.mjs` | `resolveSession`、`foreground`/虚拟屏、eval、截图 | **是（共享账号）** | `sem.<TOOLS_SHARE_DOMAIN>` | **E3** |
| 15 | `backlink/scripts/similarweb-query.mjs` | `resolveSession`、虚拟屏、eval、`network --raw`、截图 | **是（共享账号）** | `sim.<TOOLS_SHARE_DOMAIN>` | **E3**（需单进程 CDP network） |
| 16 | `backlink/scripts/similarweb-batch.mjs` | `resolveSession`、虚拟屏、eval、截图 | **是（共享账号）** | `sim.<TOOLS_SHARE_DOMAIN>` | **E3** |
| 17 | `backlink/scripts/similarweb-keywords.mjs` | `resolveSession`、虚拟屏、eval、截图 | **是（共享账号）** | `sim.<TOOLS_SHARE_DOMAIN>` | **E3** |
| 18 | `backlink/scripts/dev/similarweb-scroll-ab.mjs` | `resolveSession`、窗口对比、eval、截图（开发实验） | **是（共享账号）** | `sim.<TOOLS_SHARE_DOMAIN>` | **E3** |
| 19 | `backlink/scripts/ground-truth.mjs` | `sessionForUrl`、`batchBrowser`、`dedicated`、eval、截图 | **是（经 tools-share）** | `sem.*` / `sim.*` | **E3** |
| 20 | `backlink/scripts/harvest-paginated.mjs` | `sessionForUrl`、`batchBrowser`、`dedicated`、eval、type、截图 | **是（经 tools-share）** | `sem.*` / `sim.*` / 目标站 | **E3** |
| 21 | `backlink/scripts/self-test.mjs` | 会话名、eval、本地测试页 | 否（本地 fixture） | 本地 | **E1** |
| 22 | `backlink/scripts/inspect-page.mjs` | `defaultSession`、`openAndEval`、`dedicated`、截图 | 否（视被测站） | 任意外链候选站 | **E1** |
| 23 | `backlink/scripts/page-read.mjs` | `defaultSession`、`openAndEval`、`dedicated`、截图 | 否（视被测站） | 任意网页 | **E1** |
| 24 | `backlink/scripts/harvest-commenters.mjs` | `defaultSession`、`openAndEval`、`dedicated`、截图 | 否（公开博客/论坛） | 任意外链页 | **E1** |
| 25 | `backlink/scripts/footprint-discover.mjs` | `defaultSession`、`openAndEval`、eval、截图 | 否/可选（Google SERP） | `www.google.com` 等 | **E1** |
| 26 | `backlink/scripts/adapter-phpld.mjs` | 会话名、`dedicated`、eval、截图 | 否（免登目录探测） | phpLD 目录站 | **E1** |
| 27 | `backlink/scripts/adapter-phpld-submit.mjs` | `dedicated`、eval、click、截图 | 视目录站（多免登） | phpLD 目录站 | **E1/E2** |
| 28 | `backlink/scripts/safe-fill.mjs` | 会话名、`makeSubmitGuard`、eval、click/type、截图 | 视目标站 | 任意提交表单站 | **E1/E2** |
| 29 | `backlink/scripts/release-submit-guard.mjs` | `releaseSubmitGuard`、eval | 视目标站 | 任意提交表单站 | **E1/E2** |
| 30 | `backlink/scripts/submit-directory.mjs` | 会话名、`dedicated`、eval、click、截图 | 视目标站（部分需登录/OAuth） | 目录提交站 | **E2** |
| 31 | `backlink/scripts/submit-known.mjs` | `openAndEval`、`dedicated`、eval、click/type/select、截图 | 视目标站 | 已知表单目录站 | **E2** |

#### C. `rankup` Skill（53 个）

| # | 脚本路径 | 调用通道 | 用到的 opencli 能力 | 依赖登录态 | 目标站点 | 迁移去向 |
|---|---|---|---|---|---|---|
| 1 | `rankup/scripts/aitdk-opencli.sh` | 直调 CLI(bash) | 会话名、`dedicated`、`frames`、`eval --frame`、合成 Alt+D、React 指针序列 | **需 Chrome AITDK 扩展** | 任意站 + `extension.aitdk.com` | **O-KEEP** |
| 2 | `rankup/scripts/aitdk-batch.sh` | 调 `aitdk-opencli.sh` | 多 worker 窗口槽位、`window status` | **需 Chrome AITDK 扩展** | 批量站 + AITDK | **O-KEEP** |
| 3 | `rankup/scripts/select/leading-indicator.mjs` | 直调 CLI | **Adapter `opencli google search`**、`doctor` | 可选（Chrome Google 防风控） | `www.google.com` | **O-KEEP**（或评估换 ego google learning） |
| 4 | `rankup/scripts/demand/reddit-wishes.mjs` | 直调 CLI | **Adapter `opencli reddit search`**、`doctor` | **是（Reddit Cookie）** | `www.reddit.com` | **O-KEEP**（另有 RSS/OAuth 路由） |
| 5 | `rankup/scripts/demand/ai-probe.mjs` | `_chatgpt_web` + CLI | 会话+锁+`keep-alive`、`dedicated`、eval、**Adapter `google search` / 旧 `chatgpt ask`** | **是** | `chatgpt.com`, `google.com` | **E2（网页问答）+ O-KEEP（`--fetch-google` adapter）** |
| 6 | `rankup/scripts/demand/_chatgpt_web.mjs` | 直调 CLI | 并发锁(`_chatgpt_guard`)、`keep-alive`、`dedicated`、eval、click/type | **是** | `chatgpt.com` | **E2**（高杠杆公共层，1 处改带 4 脚本） |
| 7 | `rankup/scripts/demand/_geo_fixed_script.mjs` | `_chatgpt_web` | 复用 `_chatgpt_web` + `doctor` | **是** | `chatgpt.com` | **E2**（随 `_chatgpt_web`） |
| 8 | `rankup/scripts/geo-loop.mjs` | `_chatgpt_web` | 复用 `_chatgpt_web` + `doctor` | **是** | `chatgpt.com` | **E2**（随 `_chatgpt_web`） |
| 9 | `rankup/scripts/demand/_lib.mjs` | 直调 CLI | `dedicated`、eval、截图、`doctor` 探测（公共库） | 否 | 通用 | **E1**（高杠杆公共层） |
| 10 | `rankup/scripts/demand/boards.mjs` | 直调 CLI + `_lib` | `dedicated`、eval、截图 | 否/可选 | ProductHunt, Toolify, TAAFT, Traffic.cv, TrustMRR | **E1** |
| 11 | `rankup/scripts/demand/chrome-stats.mjs` | 直调 CLI | 会话名、`dedicated`、eval、截图 | 否/可选 | `chrome-stats.com`, `chromewebstore.google.com` | **E1** |
| 12 | `rankup/scripts/demand/freelance-demand.mjs` | 直调 CLI | 会话名、`dedicated`、eval、截图 | 可选（闲鱼等） | Freelancer, Fiverr, Upwork, Goofish | **E1/E2** |
| 13 | `rankup/scripts/demand/game-newtitles.mjs` | 直调 CLI | 会话名、`dedicated`、eval、截图 | 否 | SteamDB, Steam, itch.io, Poki, IGDB | **E1** |
| 14 | `rankup/scripts/demand/reviews-mine.mjs` | 直调 CLI | 会话名、`dedicated`、eval、截图 | 否/可选 | App Store, Google Play, Trustpilot, G2, Capterra | **E1** |
| 15 | `rankup/scripts/demand/payment-referrers.mjs` | core + `lib-tools-share` | `dedicated`、eval、截图、经 backlink 查引荐 | **是（共享账号）** | `payjs.cn` + Semrush/Similarweb | **E3** |
| 16 | `rankup/scripts/analytics-beacon-check.mjs` | 直调 CLI | 会话名、`foreground`、eval、`network --all`、click、截图 | 否（测自家站点） | 自有产品站 | **E1**（单进程 ego CDP `Network.enable`） |
| 17 | `rankup/scripts/homepage-shots.mjs` | 直调 CLI | 会话名、`dedicated`/`background`、eval、截图、scroll、type、dialog | 否 | 任意竞品首页 | **E1** |
| 18 | `rankup/scripts/pagespeed.mjs` | 直调 CLI | 会话名、`dedicated`/`foreground`、eval、click、截图、`doctor` | 否 | `pagespeed.web.dev` | **E1** |
| 19 | `rankup/scripts/gt-browser.mjs` | 直调 CLI | 会话名、`dedicated`/`background`/`foreground`、eval、截图 | 否/可选（防风控） | `trends.google.com` | **E1** |
| 20 | `rankup/scripts/gt.py` | 调 `gt-browser.mjs` | 透传会话名参数给 `gt-browser.mjs` | 否/可选 | `trends.google.com` | **E1**（随 `gt-browser.mjs`） |
| 21 | `rankup/scripts/archive/gt-v1/gt-browser.mjs` | 直调 CLI（已归档） | 会话名、`dedicated`、eval、type、截图 | 否 | `trends.google.com` | **不迁移（已归档）** |
| 22 | `rankup/scripts/archive/gt-v1/gt.py` | 直调 CLI（已归档） | 会话名、`doctor` | 否 | `trends.google.com` | **不迁移（已归档）** |
| 23 | `rankup/scripts/sitedata.mjs` | `opencli-core` | 会话名、`dedicated`、batch、eval、`extract` | 可选 | `sitedata.dev` | **E1**（走 core 自动切） |
| 24 | `rankup/scripts/seo-webcafe.mjs` | 直调 CLI | 固定会话 `webcafe-nav`、eval 页内 `fetch`（支持 `--guest` 回落） | 可选（登录享高配额） | `seo.web.cafe` | **E2** |
| 25 | `rankup/scripts/webcafe-transport.mjs` | 直调 CLI | 会话名、`dedicated`/`isolated`、eval 页内 `fetch`、click（公共层） | **是** | `new.web.cafe` | **E2**（高杠杆公共层） |
| 26 | `rankup/scripts/webcafe-forum.mjs` | `webcafe-transport` | 复用 `webcafe-transport` + 截图 | **是** | `new.web.cafe` | **E2**（随 `webcafe-transport`） |
| 27 | `rankup/scripts/gsc-daily-readback.mjs` | 直调 CLI | 会话名、`dedicated`、`extract` | **是（Google）** | `search.google.com/search-console` | **E2** |
| 28 | `rankup/scripts/gsc-domain-verify.mjs` | 直调 CLI | 会话名、`foreground`、eval、click/fill、截图 | **是（Google）** | `search.google.com`, Cloudflare API | **E2** |
| 29 | `rankup/scripts/gsc-export.mjs` | 直调 CLI | 会话名+`sessions`、`dedicated`、eval、`extract`、click/type/keys | **是（Google）** | `search.google.com/search-console` | **E2** |
| 30 | `rankup/scripts/gsc-remove-urls.mjs` | 直调 CLI | 会话名、`dedicated`、eval、截图 | **是（Google）** | `search.google.com/search-console` | **E2** |
| 31 | `rankup/scripts/gsc-request-indexing.mjs` | 直调 CLI | 会话名、`dedicated`、eval、截图 | **是（Google）** | `search.google.com/search-console` | **E2** |
| 32 | `rankup/scripts/ga4-attribution-probe.mjs` | 直调 CLI | 会话名、eval、scroll | **是（Google/Bing）** | `analytics.google.com`, `www.bing.com` | **E2** |
| 33 | `rankup/scripts/ga4-gsc-link.mjs` | 直调 CLI | 会话名、`dedicated`、eval、click/scroll、截图 | **是（Google）** | `analytics.google.com` | **E2** |
| 34 | `rankup/scripts/ga4-internal-filter.mjs` | 直调 CLI | 会话名、`foreground`、**`frames` + `eval --frame`**（`tagmanager.google.com/lite`）、select | **是（Google）** | `analytics.google.com`, `tagmanager.google.com` | **E2**（普通跨源 iframe，ego 可用 `snapshot subtree` 或 CDP frame eval） |
| 35 | `rankup/scripts/ga4-report-readback.mjs` | 直调 CLI | 会话名、eval、`extract`、`state/find`、click/type | **是（Google）** | `analytics.google.com` | **E2** |
| 36 | `rankup/scripts/ga4-setup.mjs` | 直调 CLI | 会话名、`foreground`、eval、click/fill/keys、dialog、截图 | **是（Google）** | `analytics.google.com` | **E2** |
| 37 | `rankup/scripts/google-oauth-client.mjs` | 直调 CLI | 会话名、`dedicated`、eval | **是（Google）** | `console.cloud.google.com` | **E2** |
| 38 | `rankup/scripts/bing-import-from-gsc.mjs` | 直调 CLI | 会话名、`foreground`、eval、click/fill/check/uncheck | **是（Bing+Google）** | `www.bing.com/webmasters` | **E2** |
| 39 | `rankup/scripts/bing-recommendations.mjs` | 直调 CLI | 会话名、`dedicated`、eval | **是（Bing）** | `www.bing.com/webmasters` | **E2** |
| 40 | `rankup/scripts/clarity-setup.mjs` | 直调 CLI | 会话名、`foreground`、eval、截图 | **是（Microsoft）** | `clarity.microsoft.com` | **E2** |
| 41 | `rankup/scripts/clarity-recordings-readback.mjs` | 直调 CLI | 会话名、`dedicated`、eval、click | **是（Microsoft）** | `clarity.microsoft.com` | **E2** |
| 42 | `rankup/scripts/webmaster-sitemap.mjs` | 直调 CLI | 会话名、`foreground`、eval、截图 | **是（Google/Bing/Yandex）** | GSC / Bing / Yandex | **E2** |
| 43 | `rankup/scripts/yandex-setup.mjs` | 直调 CLI | 会话名、`foreground`、eval、截图 | **是（Yandex）** | `webmaster.yandex.com` | **E2** |
| 44 | `rankup/scripts/naver-setup.mjs` | 直调 CLI | 会话名、`dedicated`、eval、截图 | **是（Naver）** | `searchadvisor.naver.com` | **E2** |
| 45 | `rankup/scripts/ahrefs-setup.mjs` | 直调 CLI | 会话名、`foreground`、select、dialog、截图 | **是（Ahrefs）** | `app.ahrefs.com` | **E2** |
| 46 | `rankup/scripts/ahrefs-site-audit.mjs` | 直调 CLI | 会话名、eval、截图 | **是（Ahrefs）** | `app.ahrefs.com` | **E2** |
| 47 | `rankup/scripts/site-onboard.mjs` | 直调 CLI | 会话名、`dedicated`、eval（编排多个站长工具） | **是（多平台）** | GSC/Bing/GA4/Clarity 等 | **E2**（随下游脚本切换） |
| 48 | `rankup/scripts/spaceship-cart.mjs` | 直调 CLI | 会话名+`keep-alive`、`dedicated`、eval、click、`state/find` | **是（Spaceship）** | `www.spaceship.com` | **E2**（人机接管付款页：ego `handOff` 更合适） |
| 49 | `rankup/scripts/anyway-checkout-sessions.mjs` | 直调 CLI | 会话名、`dedicated`、eval、click | **是（Anyway）** | `app.anyway.sh` | **E2** |
| 50 | `rankup/scripts/anyway/scripts/archive-product.mjs` | 直调 CLI | 会话名、`dedicated`、click、`doctor` | **是（Anyway）** | `app.anyway.sh` | **E2** |
| 51 | `rankup/scripts/anyway/scripts/create-product.mjs` | 直调 CLI | 会话名、`dedicated`、eval、click/type/fill、`state/find`、`doctor` | **是（Anyway）** | `app.anyway.sh` | **E2** |
| 52 | `rankup/scripts/anyway/scripts/create-webhook.mjs` | 直调 CLI | 会话名、eval、click/fill/keys、`state/find`、`doctor` | **是（Anyway）** | `stg.anyway.sh`, `app.anyway.sh` | **E2** |
| 53 | `rankup/scripts/anyway/scripts/stg/pay-test.mjs` | 直调 CLI | 会话名、`dedicated`、eval、`network --all`、click/fill/select、截图、`doctor` | **是（Anyway Stg）** | `stg.anyway.sh` + 测试支付页 | **E2**（单进程 ego CDP network） |

#### D. `agent-fleet` Skill（1 个）

| # | 脚本路径 | 调用通道 | 用到的 opencli 能力 | 依赖登录态 | 目标站点 | 迁移去向 |
|---|---|---|---|---|---|---|
| 1 | `agent-fleet/bin/chatgpt-web-ask.mjs` | 复用 `rankup/scripts/demand/_chatgpt_web.mjs` | 会话名+`keep-alive`+`sessions`（注：代码写 `-f json` 与 2.0 不兼容）、eval（`sessionStorage` 存元数据） | **是（ChatGPT）** | `chatgpt.com` | **E2**（随 `_chatgpt_web.mjs` 一并迁 ego；ego TaskSpace 天然常驻保活） |

#### E. 文档与配置盘点汇总（102 份，按 Skill 分组）

| Skill | 文档数 | 核心须同步改写的文档 |
|---|---:|---|
| `opencli` | 16 | `SKILL.md`、`references/drivers.md`、`references/session-laws.md`、`references/browser-driving.md`、`references/data-extraction.md`、`references/troubleshooting.md`、`evals/evals.json`、`skill.json`（其余 `adapters.md`/`our-fork.md`/`field-notes.md`/站点笔记按需加标注） |
| `backlink` | 22 | `SKILL.md`、`references/browser-runtime.md`、`references/browser-runtime-detail.md`、`references/authorized-data-sources.md`、`references/data-source-operations.md`、`references/skill-inventory.md`、`evals/evals.json` |
| `rankup` | 49 | `SKILL.md`、`references/discipline/browser.md`、`references/discipline/browser-rendering.md`、`references/integrations/browser-data.md`、`references/capability-map.md`、`references/search-platforms.md`、`references/analytics-platforms.md`、`references/seo-geo.md`、`references/payments-anyway.md`、`data/provider-capabilities.json` |
| `platforms` | 6 | `semrush/OVERVIEW.md`、`similarweb/OVERVIEW.md` 及 4 个 `PAGE.md`（仅声明走统一入口，减少硬编码 `opencli` 命令） |
| `blog` | 3 | `SKILL.md`、`references/review-eval.md`、`references/roles.md` |
| `agent-fleet` | 2 | `skill/references/operations.md`、`skill/evals/evals.json` |
| `autopilot` | 2 | `references/phase-library.md`、`evals/evals.json` |
| 根目录 | 2 | `README.md`、`package.json` |

---

## 二、能力对照表：opencli vs ego lite（含实测缺口）

> 对照基准：`opencli 2.0.3-yan.1`（扩展 `1.7.2`） vs `ego lite 0.6.4.31`（指南 `v2.2.1`），关键项均已在 Mini 实测验证。

| 能力维度 | opencli 现状 | ego lite 对应能力与实测结果 | 对等度 | 缺口与应对 |
|---|---|---|---|---|
| **会话隔离 & 多页并行** | `--session <name>` 标签页租约，每页独立会话名，无名撞车风险高 | `await taskSpace(name, { profileId? })` + `task.page("p1")` / `task.newPage()`，天然按 TaskSpace 隔离 | **ego 更强** | 命名加机器前缀 `oc:<session>` 防撞用户空间（`EGO_TASK_SPACE_NAME_IN_USE`） |
| **会话列举 & 差集回收** | `opencli browser sessions` + 逐个 `close`（`reconcileSessions`） | `await listTaskSpaces()` + `await task.finish({ keep: [] })` | **完全等价** | 回收时仅关 `createdBy === "agent" && ownership === "agent"` 且命中前缀的空间，绝不碰用户空间 |
| **窗口模式 & 不抢焦点** | `dedicated`（副屏网格避让）/ `background`（hidden 会被节流）/ `foreground`（抬窗） | `ensure-ego.sh` 后台隐藏运行；隐藏状态下页面恒 `visible`、rAF 60fps、可信输入正常，不占副屏、不抢前台 | **ego 更强** | 无需 `lib-automation-window.mjs` 的虚拟屏/JXA 移窗；冷启动必须包 `ensure-ego.sh` 还原前台 |
| **临时保活 & 人机移交** | `--keep-alive`（传 `idleTimeout:-1`）+ `--window foreground` 提示人工接管 | TaskSpace 默认持久存在直至 `finish({ keep: [] })`；人机接管有原生 `task.handOff()` / `takeOverTaskSpace(id)` | **ego 更强** | 需严格在 `finally` 调用 `finish({ keep: [] })`（除非调用方显式 `keepAlive: true`） |
| **执行 JS（`eval`）** | `opencli browser --session s eval "<js>"`（上下文跨调用持续，须包 IIFE） | `await page.evaluate(fnOrString, arg)`（支持传 JSON 参数、自动序列化返回） | **完全等价** | `page.evaluate()` 无单次 timeout 选项，长逻辑内部加 deadline 防安全超时 |
| **页内带 Cookie 请求** | `eval` 里写 `fetch(..., {credentials:'include'})` | 原生 `await page.fetch(url, { method, headers, body, saveAs, timeout })`，支持二进制直接落盘 | **ego 更强** | 直接替代 `seo-webcafe.mjs` / `webcafe-transport.mjs` 手搓 eval fetch |
| **页面语义快照（`state` / `find`）** | `state --source ax\|dom` 返回 `[N]` ref；`find` 返回匹配项 | `await page.snapshot({ scope: "only_within_viewport" \| "full_page" \| "subtree", root })` 返回 `@N` ref + `loc=role:/css:/href:` | **完全等价** | 实测 `full_page` 正常；注意 ref 语法为 `@21` 而非 `21`，封装层自动转换 |
| **可信输入 & 表单交互** | `click` / `fill` / `type` / `keys` / `select` / `check` / `upload` / `drag`（2.0 守护拒绝 `Input.imeSetComposition`） | `page.click/fill/selectOption/focus/press/setInputFiles/waitForFileChooser/dragAndDrop` + `keyboard.*`/`mouse.*` + `keyboard.paste` + CDP IME（`probe.sh` 全绿） | **ego 更强** | `keyboard.paste()` 临时改系统剪贴板后复原（changeCount+2）；纯文本优先 `fill`/`insertText`；仅指针动作接受 `label` 参数 |
| **等待机制（`wait`）** | `wait selector/text/time/xhr/download`（1.8.7 `wait time` 曾假睡） | `waitForSelector` / `waitForURL` / `waitForFunction` / `waitForLoadState` / `waitForTimeout` / `waitForEvent("popup"\|"download")` | **ego 更强** | `wait text` 用 `waitForFunction` 或 `waitForSelector('text=...')` 映射 |
| **截图 & 视口控制** | `screenshot --width --height --full-page`；2.0 移除 `viewport` 子命令，须靠 `cdp.mjs` 进程内维持 | `page.screenshot({ path, fullPage, clip })` + `page.cdp("Emulation.setDeviceMetricsOverride", ...)`（**实测返回 `{w:390,h:844}` 成功**） | **ego 更强** | `path` 必须绝对路径；偶发 15s `EGO_PAGE_UNRESPONSIVE` 重试一次；视口覆盖随单次进程退出失效，须在同脚本内完成设置+测量+截图 |
| **原生 CDP & CPU 降速 & 控制台** | 2.0 拒绝 `Emulation.setCPUThrottlingRate` 与 `Input.imeSetComposition`，`console` 读不到消息 | `page.cdp(...)` + `task.cdp(...)` 全开放；`probe.sh` 实测 CPU 4x 降速生效、`egoAutomated.disable` + `Runtime.enable` + `page.events()` 读控制台生效 | **ego 更强** | 调 `egoAutomated.disable` 会暂时暴露 CDP 检测给站点，仅调试/验收页开启，风控站不开 |
| **网络抓包（`network` / `--raw`）** | 扩展在后台持续缓冲请求，跨 CLI 调用可随时 `network` / `--detail` / `--raw` | `page.cdp("Network.enable", { maxTotalBufferSize, maxResourceBufferSize })` + `page.events()` + `Network.getResponseBody`（**Mini 实测 `ok:true, len:577` 通过**） | **有条件等价（关键差异）** | **缺口**：ego 每次 `ego-browser nodejs` 退出即断 CDP，**不能跨进程回溯上一条命令的请求**。必须在单进程批处理（`batchBrowser` / `runBrowserScript`）内先 `Network.enable` 再 `goto` 再读 `events()` |
| **正文抽取（`extract`）** | 内置 DOM→Markdown 段落分块抽取（带 `next_start_char` 游标） | 无内置 `extract` API | **可封装补齐** | 在 `opencli-core.mjs` 的 ego 后端内用 `page.evaluate()` 内置轻量 DOM→文本/Markdown + 字符游标切片即可 100% 兼容 |
| **下载 & 本地接收端** | `wait download` + `scripts/receiver.mjs`（页内 POST 到 `127.0.0.1`） | 原生 `page.waitForEvent("download")` + `download.saveAs(absPath)`；且兼容 `receiver.mjs` | **ego 更强** | 临时下载文件随脚本结束销毁，必须在同一脚本里 `saveAs` 到绝对路径 |
| **原生弹窗（`dialog`）** | `dialog accept/dismiss`（实测原生 alert 会堵死会话锁导致 `dialog accept` 排不进去） | `receipt.dialog` / `page.info()` + `page.acceptDialog()` / `page.dismissDialog()` | **ego 更强** | 依然保留 `captureSample` 超时短熔断与 `finish` 兜底 |
| **普通跨源 iframe**（如 GA4 `tagmanager.google.com/lite`） | `frames` 列举 + `eval --frame N` | `page.snapshot({ scope: "subtree", root: "@N" })` 支持跨源 iframe 语义点击/填表；`page.cdp("Page.getFrameTree")`（实测可用）+ `Target.attachToTarget` 可执行 frame eval | **基本等价（需封装）** | 需在 ego 后端补一个 30 行 `evalInFrame(page, matchUrl, fn)` 工具，替代 `ga4-internal-filter.mjs` 的 `frames`/`eval --frame` |
| **Chrome 扩展注入面板**（AITDK `plasmo-csui#aitdk-csui`） | 真实 Chrome Profile 2 装着 AITDK 3.2.0 等 20+ 扩展，`frames` + `eval --frame` 可达 | **硬缺口**：ego lite 实测 `Default/Extensions` 为空，且内置 `Ego Chrome Web Store Promo Blocker`，未装 AITDK 等第三方扩展 | **硬缺口（不可替代）** | **永久留 opencli**（`aitdk-opencli.sh` / `aitdk-batch.sh`） |
| **OpenCLI 站点 Adapter（160+ 站）** | `opencli <site> <cmd>`（实仓在用：`google search`、`reddit search`、旧 `chatgpt ask`） | **硬缺口**：ego 无通用 160+ adapter 生态（仅有 3 个示例 learnings：`google`/`github`/`x-com`） | **硬缺口（不可替代）** | **永久留 opencli**；`opencli-core.mjs` 识别非 `browser` 子命令自动路由 opencli |
| **配额站单采集者锁（Semrush / Similarweb）** | 靠两层：① daemon 同名会话写排队；② `lib-tools-share.mjs` 的 OS `mkdir` 锁 | **硬缺口**：ego TaskSpace **无跨进程串行队列锁**；多进程同调 `taskSpace("semrush-nav")` 会并发互踩 | **硬缺口（须架构补齐）** | 必须把 `$TMPDIR/<user>-tools-share-<tool>.lock`（以及配额站 session 级 OS 锁）提升到 `opencli-core.mjs` 统一强制，**跨后端共享同一把 OS 锁** |
| **真实 Chrome 已登录账号 & Profile 导入** | 扩展直连用户正在用的 Chrome Profile 2，所有登录态现成可用 | **当前实测缺口**：Mini ego 仅 1 个空 Profile `Default`，实测 5 站全未登录；`ego-browser import list` 返回 Chrome `profiles: []` | **当前核心阻断** | 见第三节三条免手动登录态迁入路径 |
| **Chrome 原生窗口/扩展运维** | `opencli browser chrome call windows.getAll`、`opencli doctor`、`daemon restart` | 不适用（非 Chrome 实例） | **专属于 opencli** | `orphan-windows.mjs` / `daemon-restart-safe.mjs` 永久留 opencli |
| **内置 Node 环境限制** | 普通系统 Node，完整继承 `process.env`、cwd 与 `child_process` | ego 内置 Node `v26.13.0` **不继承 shell `process.env`、不用 shell cwd、调 `child_process` 报 `ERR_UNKNOWN_ENCODING`** | **ego 专属坑** | 绝不把业务逻辑整包塞进 `ego-browser nodejs`；主进程留在系统 Node，只把纯浏览器步骤编排后喂给 `ego-browser nodejs` 并显式序列化输入参数 |

---

## 三、Mini ego 登录态实测与免手动迁入方案

### 3.1 实测结果表（2026-12-08，ego lite `0.6.4.31`，Profile: `Default` "您的 ego"）

> 实测方式：只读打开首页并等待 3.5s 渲染，读取最终 URL、标题、可见按钮与表单元素，**未做任何点击、输入或登录动作**；结束立即 `task.finish({ keep: [] })` 并核对 `listTaskSpaces()` 无残留。

| 站点 | 请求 URL | 实测落地 URL | 是否已登录 | 实测客观证据 |
|---|---|---|---|---|
| **seo.web.cafe** | `https://seo.web.cafe/` | `https://seo.web.cafe/` | **否（未登录）** | 导航栏 `登录`（`/api/oauth/login?next=%2F`）`display:block, visible:true`；`退出登录`（`/api/oauth/logout`）`display:none, visible:false` |
| **Google Search Console** | `https://search.google.com/search-console` | `https://search.google.com/search-console/about` | **否（未登录）** | 自动 302 跳转至未登录宣传页 `/about`，显示「立即使用」「前往 Google Search Console」 |
| **Bing Webmasters** | `https://www.bing.com/webmasters` | `https://www.bing.com/webmasters/about` | **否（未登录）** | 自动 302 跳转至 `/about`，顶栏显示 `Sign In`、`Get started for free` |
| **ChatGPT** | `https://chatgpt.com/` | `https://chatgpt.com/` | **否（未登录）** | 页面显示「登录」「免费注册」「登录后即可获取基于已保存聊天的回答」 |
| **Appfigures** | `https://appfigures.com/` | `https://appfigures.com/` | **否（未登录）** | 首页营销页显示 `Log In`、`Sign up for free` 与试用留资表单 |
| **Tools Share 面板** | `https://dash.3ue.co/zh/#/page/m/home` | — | **未测** | **原因**：按硬约束实测全程查询 `fleet status \| grep zitie-xcheck`，单 `2026-12-08T06-12-41-421Z-detach-5f5a327c`（`zitie-xcheck`）持续处于 `running`（94m→106m46s，最后心跳 `07:59:12Z`），严禁触碰共享账号面板以免顶掉对方登录。另：同一 `Default` Profile 其余 5 站均为空白登录态，推测此站同样未登录。 |

### 3.2 如何把登录态免手动弄进 ego（不推给用户动手）

按 `ego-browser` 指南 `v2.2.1`、本机 CLI `ego-browser help import` 与全局 `AGENTS.md §0`（用户无法动手操作，缺的靠脚本/工具自动完成，做不到交回派单方修脚本），有三条工程路径，按推荐顺序如下：

#### 路径 1（首选一次性迁入）：修复 `ego-browser import` 导入 Chrome `Profile 2`

- **现状卡点（实测发现）**：
  - `~/Library/Application Support/Google/Chrome/Local State` 中实际存在 2 个 Profile：`Default`（`少侠`）与 `Profile 2`（`少侠`，装着 OpenCLI 1.7.2、AITDK 等实际工作扩展与登录态）。
  - 但实测 `ego-browser import list` 输出：
    `{"browser_sources":[{"browser_source":"chrome","display_name":"Chrome","is_default_browser":true,"profiles":[],"source_version":"158.0.8127.36"}],"success":true}`
    ——`profiles` 为空数组 `[]`。
  - **根因推测**：与 `opencli/references/drivers.md` 记载的 `agent-browser` 遇阻同源——macOS TCC 限制 `ego lite.app` 读取 `~/Library/Application Support/Google/Chrome`，或 Chrome 正在运行占用目录；此外导入 Cookie/密码解密时 macOS Keychain 的 `Chrome Safe Storage` 会校验调用进程签名。
- **工程落地动作（需另授权 + 交回派单方验证）**：
  1. 授予 `ego lite.app` 完全磁盘访问权限（或在隔离验证单里实测 `ego-browser import --browser chrome --profile "Profile 2" --data-path "$HOME/Library/Application Support/Google/Chrome" --no-default`——注意不加 `--clear-existing-profiles`，并记录新生成的 `profileId`）。
  2. 若导入触发 macOS Keychain `Chrome Safe Storage` 授权弹窗，记录具体卡点交回派单方一次性放行，之后新 Profile 即可永久复用（`taskSpace(name, { profileId })`）。
  3. **导入前必须排除或立即清理共享账号 Cookie**（`dash.3ue.co` / `sem.*` / `sim.*`），或明确单边迁入后即关闭 Chrome 端面板，避免双活顶号！

#### 路径 2（自有账号长期最稳）：`ensure-login` 自动化脚本 + 密码管理器/Google SSO

- 参考本仓库已落地的 `opencli/scripts/webcafe-ensure-login.mjs` 模式，将其泛化为 `opencli/scripts/ego/ensure-login.mjs --site <key>`：
  - **单点登录串联**：6 个站点里，`seo.web.cafe`（`new.web.cafe` OAuth）、`search.google.com/search-console`、`bing.com/webmasters`（支持 Google 账号登录）、`chatgpt.com`（支持 Continue with Google）高度收敛到 **Google 主账号**。只要 ego 的工作 Profile 里完成一次 Google 主账号登录，其余 3–4 个站均可由脚本自动点 `Continue with Google` + 选定明确邮箱账号完成静默登录（无需每站存密码）。
  - **非 Google 账号（Appfigures / Anyway / Spaceship / Naver / Yandex）**：从 macOS Keychain（`security find-generic-password`，实测 Mini 已装 `/usr/bin/security`；未装 `op`/`bw`/`pass` CLI）或本机加密凭据源在系统 Node 侧读取后，仅在内存注入一次性脚本执行 `page.fill()` + `page.click()`（严禁落盘、严禁打印）。
  - **遇 Passkey / 2FA / Turnstile 验证码时的纪律**：脚本把账号、前置页面、非敏感字段全部跑完并调用 `await task.handOff()`；若缺少自动填/过验能力，**明确交回派单方补齐 `ensure-login` 脚本或由派单方安排一次性系统授权**，不在报告里写「请用户手动登录」。

#### 路径 3（仅限 Tools Share 面板的免面板直连）：`SEM_GMITM` / `SIM_GMITM`

- `backlink/scripts/lib-tools-share.mjs:326` 已内置直连路径：`https://sem.<TOOLS_SHARE_DOMAIN>/home/?__gmitm=<token>`。
- 若未来决定将 Semrush/Similarweb 单边切到 ego，可直接用该直连机制建会话而免去打开 `dash.3ue.co` 面板；但需注意直连拿不到面板配额/到期日，且**仍受同一账号并发限制**（不可与 Chrome 并行）。

---

## 四、统一后端设计方案与迁移路线

### 4.1 实施前须对齐的 5 个关键决策点（各附默认答案）

| # | 对齐点 | 默认推荐答案 | 若选其他项的影响 |
|---|---|---|---|
| 1 | **默认后端策略** | `OPENCLI_BACKEND=auto`（默认）：按能力矩阵优先选 **ego**；仅当命中 ego 硬缺口（adapter / Chrome 扩展 / Chrome API）或 ego 不可用/未登录且配置允许回退时，自动回退 **opencli** 并记录 `fallbackReason` | 若强设 `ego` 不回退，现阶段所有未迁登录态脚本会立即全红 |
| 2 | **两份 `opencli-core.mjs` 的去留** | **先同步消除 9 个导出漂移**，把双后端实现拆到独立模块 `opencli/scripts/ego-backend.mjs`；`backlink/scripts/opencli-core.mjs` 改为优先动态加载 `opencli` 规范版，仅在 `opencli` 未安装时回落 vendored 副本，并用 `vendored-core-sync.test.mjs` 卡死 0 漂移 | 若继续放任漂移，`backlink` 30 个脚本永远停在 1.x 且吃不到双后端红利 |
| 3 | **共享账号配额站（Semrush / Similarweb）迁移节奏** | **最后一批（批 4）整组单边切换**；在此之前，这 16 个脚本在 `QUOTA_SITES` 路由表里显式钉死 `backend: 'opencli'`，严禁 ego 与 Chrome 双活 | 若允许单个脚本回退混跑，会绕过 daemon 会话锁造成账号被踢/降级 |
| 4 | **`rankup` 53 个直调脚本的改造策略** | **不逐个重写 53 个脚本的业务代码**；先统一改造 4 个高杠杆公共层（`_chatgpt_web.mjs`、`webcafe-transport.mjs`、`demand/_lib.mjs`、新增 `rankup/scripts/_browser.mjs` 收口 GSC/GA4/Bing/Anyway 共用命令），其余零散脚本按使用频次分批接入 `opencli-core.mjs` | 若逐个手改 53 个文件，返工成本极高且易引入回归 |
| 5 | **ego Profile 策略（Mini & MacBook 共用）** | 默认用 ego `Default`（或导入后命名的固定工作 Profile，通过 `EGO_PROFILE_ID` 环境变量覆盖，默认不传即用默认 Profile）；所有自动空间统一前缀 `oc:` | 不加前缀易与用户或其它 agent 空间撞名报 `EGO_TASK_SPACE_NAME_IN_USE` |

---

### 4.2 三版架构方案对比与推荐

| 维度 | 方案 A：逐命令子进程映射（Per-Command Spawn） | **方案 B（推荐）：双层统一内核 + 批处理单进程编译执行** | 方案 C：自建常驻 Ego Worker Daemon |
|---|---|---|---|
| **核心做法** | `opencli-core.mjs` 的 `opencli()` 每次调用翻译成 1 次 `ego-browser nodejs -e '...'` 复用同名 `taskSpace` | ① `opencli-core.mjs` 统一路由 `resolveBackend()`；② 单步调用走 `taskSpace("oc:" + session)`；③ `batchBrowser` / `openAndEval` / `openAndExtract` / 新增 `runBrowserScript` **编译为单次 `ego-browser nodejs` 执行**（单进程内完成 `Network.enable` / 视口覆盖 / `goto` / `wait` / `evaluate` / `events()` / `screenshot`）；④ 统一 OS 锁与 `site-access.jsonl` 记账 | 常驻进程跑在 `ego-browser nodejs` 内，监听 Unix socket 模拟 opencli daemon |
| **业务脚本改动量** | 走 core 的脚本零改动 | 走 core 的脚本**零改动**；需要 `network`/`viewport` 的脚本改调 `runBrowserScript` 或 `batchBrowser`（约 6 个脚本） | 零改动 |
| **跨步 `network` / `viewport` / `console` 支持** | **断裂**（每次进程退出断开 CDP，无法回溯上一条命令的网络包与视口） | **完整支持**（单进程内持 CDP 会话直至该批步骤结束） | 完整支持 |
| **多步性能** | 差（10 步 = 10 × 213ms ≈ 2.1s 纯启动开销） | **优**（1 批 N 步仅 1 次 213ms 启动，比 opencli 2.0 顺序命令快 ~78%） | 极优（<10ms） |
| **运维复杂度与风险** | 低 | **中低**（无新增常驻进程；复用已有 `ensure-ego.sh` LaunchAgent；不受 ego 内置 Node `child_process` bug 影响） | **高**（ego 自动更新会杀 daemon、内置 Node 调 `child_process` 报错、新增第二套 daemon 与僵尸清理负担） |
| **推荐结论** | 否决（跨步 network/viewport 硬伤） | **✅ 强烈推荐** | 否决（过度工程，仅在未来高频交互确有瓶颈时再议） |

---

### 4.3 方案 B 详细设计（`opencli-core.mjs` 统一后端层）

#### 1. 后端路由与自动回退机制（`resolveBackend`）

在 `opencli/scripts/opencli-core.mjs` 新增后端解析与能力判定（纯函数可离线单测）：

```js
// 优先级：显式 options.backend > 环境变量 OPENCLI_BACKEND > 能力路由默认(ego 优先)
// 返回 { backend: 'ego' | 'opencli', reason: string, fallbackAllowed: boolean }
export function resolveBackend(args, options = {}) {
  // 1. 硬绑定 opencli 的能力（绝不走 ego）：
  //    - 非 browser 子命令：adapter（opencli <site> <cmd>）、doctor、daemon、list
  //    - browser chrome call / bind / unbind
  //    - 显式声明 requiresChromeExtension: true（如 AITDK）
  //    - 处于过渡期的共享账号配额站（QUOTA_SITES，除非显式 OPENCLI_EGO_QUOTA=1）
  // 2. 显式指定 backend: 'opencli' | 'ego' 时遵从
  // 3. 默认优先 'ego'：调用前轻探 ego 可用性（单进程内缓存 60s，优先复用已运行 ego，
  //    未运行时调 scripts/ego/ensure-ego.sh 后台拉起不抢前台）
  // 4. 自动回退（仅当 fallbackAllowed=true）：
  //    - ego 未安装 / ensure-ego 失败 → 回退 opencli，日志记 fallbackReason='ego_unavailable'
  //    - 命中未支持命令或页面返回 auth 降级且 options.allowChromeAuthFallback=true
  //      → 回退 opencli，日志记 fallbackReason='ego_auth_missing'
  //    - 硬错误（参数错、目标站 404/超时、配额锁超时）绝不静默回退，防止重复打站！
}
```

#### 2. 会话命名、配额站锁与收尾（`close` / `finish`）的双后端统一

| 机制 | opencli 后端 | ego 后端 | 统一契约 |
|---|---|---|---|
| **会话名 & 守卫** | `defaultSession(base)` / `sessionForUrl(url, base)` + `guardSessionName`（拒 `$$` 3-6 位数字结尾） | 同一函数；映射到 ego TaskSpace 名 **`oc:<session>`**（如 `oc:appfigures-abc123`） | 调用方只传原 `session`，无需关心 `oc:` 前缀 |
| **配额站并发锁** | 原靠 daemon 同名写排队 + `backlink` 侧 OS `mkdir` 锁 | **下沉到 `opencli-core.mjs` 统一的 `acquireSiteLock(siteKey)`**（复用现有 `$TMPDIR/<user>-tools-share-<tool>.lock` 路径与 `owner.json` PID 探活格式！） | **两个后端共用同一把 OS 锁目录**；`pressure.mjs` 零格式改动即可同时管住 ego 与 Chrome |
| **压力体检（`pressure.mjs`）** | 查 `opencli browser sessions` + `$TMPDIR` 锁 | 同时查 `ego-browser` `listTaskSpaces()` 中 `oc:` 空间 + `opencli browser sessions` + 共享锁 | 合并输出 `tabs.ego` + `tabs.opencli`；任一后端列举失败仍判 `unknown` 不假阳性 |
| **窗口模式** | `dedicated` / `background` / `foreground` | ego 后台隐藏天然等价 `dedicated`（visible + 不抢焦点）；仅 `foreground`（人机接管）映射 `task.handOff()` | 调用方继续传 `windowMode`，ego 后端透明忽略 `dedicated`/`background` |
| **收尾（`closeSession` / `withSession`）** | `opencli browser --session <s> close` + `forgetUrl(s)` | 查找 `name === "oc:" + s` 的空间，调用 `await task.finish({ keep: [] })` + `forgetUrl(s)`；`keepAlive: true` 时跳过自动 `finish` | `withSession(s, fn)` 的 `finally` 对双后端语义完全一致 |
| **差集回收（`reconcileSessions`）** | `snapshotSessions()` 对比后逐个 `closeSession` | `snapshotSessions()` 同时快照 ego Agent 空间（`createdBy==='agent' && ownership==='agent'` 且 `name.startsWith('oc:')`）与 opencli 会话；仅按 `prefix`/`sessions` 关闭归属空间 | 绝不碰用户空间与其他 agent 空间 |
| **可观测记账（`site-access.jsonl`）** | 原字段不变，新增 `backend: "opencli"` | 写同一份 `~/.opencli/logs/site-access.jsonl`，新增 `backend: "ego"`、`egoVersion`、`fallbackReason` | `access-report.mjs` 增加按 `backend` 分组统计与回退率报表 |

#### 3. 批处理单进程执行（解决 ego CDP 断连与性能问题）

- `opencli-core.mjs` 新增底层驱动 `opencli/scripts/ego-backend.mjs`：
  - 将 `batchBrowser(session, commands, options)`、`openAndEval`、`openAndExtract` 的步骤数组序列化为 JSON，注入单次 `ego-browser nodejs` 脚本模板（通过 stdin 传入，规避 shell 转义与 `process.env` 不继承问题）。
  - 在同一 ego 进程内按需支持：
    - `options.captureNetwork: true` → 自动在 `goto` 前 `page.cdp("Network.enable", ...)`，完成后读取 `page.events()` + 按过滤器调用 `Network.getResponseBody`，返回与 `opencli browser network` 同构的 `{ entries }`！
    - `options.viewport: { width, height, mobile }` → 在同进程内 `Emulation.setDeviceMetricsOverride` → `goto` → 测量/截图 → `Emulation.clearDeviceMetricsOverride`！
    - `options.captureConsole: true` → 仅在显式要求时调 `egoAutomated.disable` + `Runtime.enable` 采集控制台错误（用于 `accept.mjs` 等验收脚本）！
    - `step.cmd === 'extract'` → 注入轻量页内正文提取与 `start`/`chunkSize`/`next_start_char` 游标切片，保持与 opencli `extract` 返回契约一致！
    - `step.args.frame` → 通过 `Page.getFrameTree` + `Target.attachToTarget` 路由到匹配跨源 iframe 执行（解决 `ga4-internal-filter.mjs`）。
  - **严格防护**：`ego-backend.mjs` 绝不调用 `Network.clearBrowserCookies` / `Network.clearBrowserCache` / `Storage.clearCookies`（遵守 ego `references/clearing-state.md` 红线）。

#### 4. 跨机兼容（Mac Mini & MacBook）

- 检测顺序：`process.env.EGO_BROWSER_BIN` → `PATH` 中的 `ego-browser` → `~/.local/bin/ego-browser`。
- Mini 上 LaunchAgent `dev.yan.ego-ensure` 保持常驻；MacBook 上若 ego 未启动，`ego-backend.mjs` 按需调 `scripts/ego/ensure-ego.sh`（自动记录前台并隐藏还原），不依赖 MacBook 装额外软件。
- 两机共存原则：仍遵守 `AGENTS.md`「后台任务一律在 Mini 执行」，避免两台机器同时驱动同一共享账号。

---

### 4.4 分批迁移计划与每批验收标准

| 批次 | 范围与数量 | 核心改动 | 具名验收标准 |
|---|---|---|---|
| **批 0：基座收口**（前置必做） | `opencli-core.mjs` + `ego-backend.mjs` + `backlink/scripts/opencli-core.mjs` + `pressure.mjs` + `access-report.mjs` + `session.sh` + `SKILL.md` | 1. 先同步修复 `backlink/scripts/opencli-core.mjs` 9 个导出漂移；<br>2. 实现 `ego-backend.mjs` 与 `resolveBackend`；<br>3. OS 配额锁下沉到 core，`pressure.mjs` 覆盖 ego+opencli；<br>4. 更新 `opencli/SKILL.md` | ① `node --test opencli/tests/*.test.mjs backlink/tests/vendored-core-sync.test.mjs` **100% 绿**；<br>② 新增 `ego-backend.test.mjs`（离线单测路由/回退/锁/回收）全绿；<br>③ 实测 `OPENCLI_BACKEND=ego` 跑通 `openAndEval`/`openAndExtract`/`batchBrowser` + 0 残留空间 |
| **批 1：无登录态 & 公开页 & 验收脚本**（立即收益，**28 个**） | `opencli`：`accept.mjs`, `clash-leak-check.mjs`, `google-region-check.mjs`, `appfigures.mjs`(公开模式)；<br>`backlink`：`self-test.mjs`, `inspect-page.mjs`, `page-read.mjs`, `harvest-commenters.mjs`, `footprint-discover.mjs`, `adapter-phpld.mjs`, `lib-evidence-scene.mjs`；<br>`rankup`：`demand/_lib.mjs`, `boards.mjs`, `chrome-stats.mjs`, `game-newtitles.mjs`, `reviews-mine.mjs`, `analytics-beacon-check.mjs`, `homepage-shots.mjs`, `pagespeed.mjs`, `gt-browser.mjs`, `gt.py`, `sitedata.mjs` 等 | 走 core 的脚本默认即切 ego；`rankup` 的 9 个直调无登录脚本接入 `opencli-core.mjs`（同时清理 1.x 位置参数语法） | ① 抽测 `accept.mjs`（双宽度 1440/390 + console 捕获）、`google-region-check.mjs`、`pagespeed.mjs`、`gt-browser.mjs`、`inspect-page.mjs` 在 Mini ego 全通过；<br>② `access-report.mjs` 确认 `backend=ego`、`fallbackReason=null`；<br>③ 前台不变、0 残留 TaskSpace |
| **批 2：打通 ego 登录态 + 自有账号高杠杆层**（**~15 个**） | 1. 解决 Chrome `Profile 2` 导入或落 `scripts/ego/ensure-login.mjs`（Google SSO + Keychain）；<br>2. 迁高杠杆公共层：`_chatgpt_web.mjs`（带 `chatgpt-web-ask.mjs`, `ai-probe.mjs`, `_geo_fixed_script.mjs`, `geo-loop.mjs`）、`webcafe-transport.mjs`（带 `webcafe-forum.mjs`）、`seo-webcafe.mjs`、`webcafe-ensure-login.mjs`、`x-research.mjs` | 公共层切 `opencli-core.mjs` + `ego`；顺手修复 `chatgpt-web-ask.mjs` 的 `sessions -f json` 2.0 兼容 bug | ① 5 站登录态复测全部为「已登录」；<br>② `webcafe-ensure-login.mjs`、`seo-webcafe.mjs translateMe`、`fleet web start/say/close` 在 ego 端到端通过且不留页 |
| **批 3：自有账号站长 & 业务后台脚本**（**~33 个**） | `rankup` 的 GSC（5 个）、GA4（5 个，含 `ga4-internal-filter.mjs` 跨源 iframe）、Bing（2 个）、Clarity（2 个）、Anyway（5 个）、Ahrefs（2 个）、Yandex/Naver/OAuth/Spaceship/Onboard（6 个）；`backlink` 提交类脚本（6 个） | 抽出 `rankup/scripts/_browser.mjs` 统一桥接 `opencli-core.mjs`，分站切换并逐站清理 1.x 位置参数 | 按站（GSC/GA4/Bing/Clarity/Anyway）各跑 1 个只读 readback 脚本实测通过（如 `gsc-daily-readback`、`ga4-report-readback`、`bing-recommendations`、`clarity-recordings-readback`、`anyway-checkout-sessions`） |
| **批 4：共享账号配额站评估与单边切换**（**16 个**，`backlink` Semrush/Similarweb + `payment-referrers`） | `lib-tools-share.mjs` 及 15 个 Semrush/Similarweb 脚本 | **须另授权确认单边切换窗口**：停用 Chrome 端 `dash.3ue.co` 会话 → 在 ego 建单边会话（或 `__gmitm` 直连）→ `semrush-overview`/`similarweb-query`/`tools-share-evidence` 改走单进程 `captureNetwork: true` | ① `pressure.mjs --tool semrush` 正确识别 ego 空间与 OS 锁；<br>② 连续跑 3 个域名 `semrush-overview` + `similarweb-query`，网络门禁全绿、0 次顶号、0 次降级 |
| **永久保留 opencli**（**12 个**） | `aitdk-opencli.sh`、`aitdk-batch.sh`、`leading-indicator.mjs`(google adapter)、`reddit-wishes.mjs`(reddit adapter)、`ai-probe.mjs`(`--fetch-google`)、`daemon-restart-safe.mjs`、`orphan-windows.mjs`、`live-check.mjs`、`lib-automation-window.mjs`、`rankup/scripts/archive/gt-v1/*`(2 个已归档)、`health.mjs`(opencli 检查分支) | 保持走 opencli，标注留存原因；不强行重写 | 既有测试与 `opencli doctor` 保持绿灯 |

---

### 4.5 `opencli/SKILL.md` 新结构大纲

> 定位升级：**全仓库唯一的网页自动化入口 Skill**（Mini & MacBook 通用，后端 ego 优先、opencli 兜底；合并原分散在 `ego-browser` 补充说明里的本地规则）。

```markdown
---
name: opencli
description: 唯一的网页自动化入口（Mac Mini & MacBook 通用）：默认 ego lite 优先（本地/预览验收、公开页、已迁入登录态的后台、E2E/IME/性能/控制台/可信输入），ego 做不到（Chrome 扩展面板、opencli 站点 adapter、未迁入 ego 的 Chrome 登录态、共享账号过渡期）自动/显式兜底走 opencli（真实 Chrome）。公开文本先用 pagesift / curl。
---

# OpenCLI（统一网页自动化入口：ego 优先，opencli 兜底）

## 一、三步选路由（开工前必看）
1. **先判要不要开浏览器**：公开静态文本/PDF/爬站 → `pagesift` / `curl` / FxTwitter API；否则进第 2 步。
2. **再选现成脚本**（严禁手点重造，跑通即沉淀）：查 `opencli/scripts/`、`rankup/scripts/`、`backlink/scripts/`、`opencli list`。
3. **再选后端（一张路由表）**：
   - 默认 **ego lite**（`opencli-core.mjs` 自动优先，或直接 `ego-browser nodejs`；先调 `scripts/ego/ensure-ego.sh`，报告记 ego 版本，每任务独立 `oc:<name>` TaskSpace，用完 `finish({ keep: [] })`）。
   - 仅 3 类硬场景走 **opencli（真实 Chrome）**：① 需 Chrome 扩展注入面板（如 AITDK）；② 需 `opencli <site> <cmd>` 站点 adapter；③ 尚未迁入 ego 登录态的站点或过渡期共享账号面板（`dash.3ue.co`）。
   - 禁区：不用 Playwright / headless / agent-browser 等沙箱浏览器（用户点名除外）。

## 二、开工前自检（双后端）
- ego 后端：`scripts/ego/ensure-ego.sh`（常驻 + 不抢前台）；版本更新后跑 `scripts/ego/probe.sh`。
- opencli 后端：`opencli doctor`（2.0 JSON 信封，核对 `extensionVersion >= 1.7.0` 与 `issues: []`）。
- 配额站开工前必跑：`node scripts/pressure.mjs --tool <semrush|similarweb>`（同时体检 ego 空间、Chrome 会话与 OS 锁）。

## 三、统一会话、锁与防打扰纪律
- 四条会话法律的统一版：一任务一空间/会话名（`defaultSession` / `oc_session`，禁硬编码、禁 Bash `$$`）；用完必还（ego `finish({ keep: [] })` / opencli `close`，父级差集回收 `reconcileSessions`）。
- 不抢焦点：ego 靠 `ensure-ego.sh` 后台隐藏；opencli 显式 `--window dedicated`（只取数可用 `background`，禁随意 `foreground`）。
- 配额站例外：固定会话名 + 跨后端统一 OS 锁 + 顺序采集，**严禁 Chrome 与 ego 双活同一共享账号**。

## 四、脚本开发与核心库（`opencli-core.mjs`）
- `OPENCLI_BACKEND=auto|ego|opencli` 环境变量与能力路由规则。
- 复合操作优先用 `batchBrowser` / `openAndEval` / `openAndExtract` / `runBrowserScript`（ego 下单进程编译执行，支持 CDP `network`、视口覆盖、控制台捕获）。
- 沉淀硬规则 & 交付报告必含「## 沉淀的脚本」。

## 五、ego 登录态与免手动接管
- Profile 导入与 `ensure-login` 自动登录（Google SSO / Keychain）；遇 2FA/验证码自动做到最后一步并 `handOff()`，不把整套操作抛给用户。

## 六、现场驱动速查（ego API & opencli 2.0 兜底对照）
- ego 精简范式（先执行 `ego-browser skill` 读当版本指南；`snapshot`/`evaluate`/`fetch`/`cdp`/`download.saveAs`/`finish`；注意内置 Node 不继承 env、绝对路径、`clearing-state` 红线）。
- opencli 2.0 兜底范式（`--session`、`--window dedicated`、adapter 发现、跨源 iframe `frames` + `eval --frame`）。

## 七、取数落盘、排障与观测
- 接收端 `receiver.mjs` 与 ego `download.saveAs`。
- 统一访问日志 `site-access.jsonl`（按 `backend` 与 `fallbackReason` 复盘：`access-report.mjs`）。
- 故障分流表（ego 故障 vs opencli daemon/扩展故障）。

## 八、自带脚本清单与参考索引
```

---

## 五、风险、二三阶影响、自我反证与需另授权事项

### 5.1 关键风险与缓解

| 风险 | 严重度 | 具体场景与证据 | 缓解措施 |
|---|---|---|---|
| **共享账号双活顶号 / 并发超限** | **高** | `dash.3ue.co` / Semrush / Similarweb 在 Chrome 与 ego 两边同时打开 → 面板判新客户端顶掉对方，或突破 Semrush 3 标签页同时 load 限制弹原生 alert 锁死 | ① 批 0 就把 OS 锁统一进 `opencli-core.mjs`；② 批 4 之前共享账号站强制钉死 `opencli`；③ 切换时单边整组迁移并先登出/关闭旧端 |
| **ChatGPT / Google 风控差异** | **中** | 新建的 ego Profile 缺乏长期浏览历史与指纹积累，刚迁入登录 Google / ChatGPT 时可能比老 Chrome 更易遇到 Turnstile / 短信二次验证 | 优先走 `ego-browser import` 复用历史 Profile 数据；ChatGPT 保持 `temporary-chat=true` + `_chatgpt_guard.mjs` 每小时 18 次限流 |
| **两份 `opencli-core.mjs` 再次漂移** | **中** | 实测 `vendored-core-sync.test.mjs` 当前已红（9 个导出分叉，`backlink` 停留在 1.x `batch`） | 批 0 第一步修绿同步测试，并把 `backlink` 改为运行时优先加载规范版 `opencli-core.mjs` |
| **跨进程 CDP 状态丢失（假空网络/假无报错）** | **中** | 若按方案 A 逐条命令 spawn `ego-browser nodejs`，进程退出即断 CDP，导致 `semrush-overview` / `analytics-beacon-check` 抓到空 network 误判 | 采用方案 B：凡涉及 `network`/`viewport`/`console` 的流程全部收进单进程批处理 |
| **跨机（Mini vs MacBook）共享账号盲区** | **中** | OS 文件锁与 `listTaskSpaces()` 仅作用于本机，拦不住另一台机器同时用同一账号 | 遵循 `AGENTS.md`：所有自动化后台任务集中在 Mini 运行，MacBook 仅作只读或无共享账号冲突操作 |
| **ego 自动更新导致 API 漂移** | **低-中** | ego lite 自动静默更新（从 12-03 的 `0.6.4.28` 已自动升到 12-08 的 `0.6.4.31`） | 每次版本变化由 `ensure-ego.sh` 检测版本号差异后自动触发 `probe.sh` 自检，并在报告里固定记录 ego 版本 |

### 5.2 二三阶影响

- **二阶影响**：一旦 `opencli-core.mjs` 统一成双后端且收口 `rankup` 公共层，原本仓库里散落 29 个仍用 1.x 位置参数语法的脚本（以及 `chatgpt-web-ask.mjs` 里 `sessions -f json` 的 2.0 隐藏坏点）会被一并根治，不再受 OpenCLI 2.x 升级破坏。
- **三阶影响**：随着无登录态与自有账号站迁到 ego，Chrome 里的自动化专用窗口与标签页噪音会减少 ~75%–88%，OpenCLI 扩展和守护进程负载大幅下降，**留在 opencli 的 AITDK / Adapter / 过渡期共享面板反而会更稳定**；但反向副作用是 `ego lite` 的默认 Profile 将从「干净验收沙箱」变成「带真实登录态的工作浏览器」，因此**必须遵守 ego `clearing-state.md` 红线（严禁跑全 Profile 清 Cookie）**，且本地项目验收若需无痕/匿名态，应建独立无登录 Profile 或按 origin 清理。

### 5.3 自我反证（红队复核本方案）

1. **反证：为何不直接把 `opencli` CLI 二进制本身套一层 shell wrapper（拦截所有 `opencli browser` 命令转给 ego），这样连 `rankup` 53 个脚本都一行不改？**
   - **证伪结论**：不可行。原因有三：① `rankup` 有 29 个脚本用 1.x 位置参数、部分脚本读 stdout 的原始字符串、部分解析 2.0 `{ok,data}` 信封，命令行层无法可靠推断跨命令的 `network`/`viewport` 生命周期（退化成已否决的方案 A）；② `aitdk-opencli.sh`、`live-check.mjs`、`orphan-windows.mjs` 必须真的连真实 Chrome，全局劫持 `opencli` 二进制会误伤它们且难以排障；③ 劫持 PATH 违反透明可观测原则，出现问题排查成本翻倍。相比之下，JS 侧 `opencli-core.mjs` + 4 个高杠杆公共层收口，改动点集中、类型清晰、可单测。
2. **反证：ego 指南说「一个目标一个 TaskSpace、不要为恢复开新空间」，本方案按 `oc:<session>` 映射会不会触发空间泄漏？**
   - **修正措施**：明确双保险——① `withSession` 的 `finally` 必调 `finish({ keep: [] })`；② 父级 `reconcileSessions` 与 `pressure.mjs` 纳入 `oc:` 空间审计，对崩溃遗留的 `oc:` Agent 空间可按前缀差集回收，并严守绝不触碰 `ownership === "user"` 或非 `oc:` 前缀空间（实测过程中存在他人任务空间 `id=261 "apily models baseline"`，验证了前缀隔离的必要性）。

### 5.4 需要另行授权 / 交回派单方拍板的事项

1. **代码修改与测试授权**（本单为只读 `review`）：实施批 0–批 3 涉及修改 `~/PROJECT/kcsx/macmini/yan-skills`（注意该仓当前处于 detached HEAD 且有他人 8 处未提交改动，实施前须先基于干净分支拉独立 worktree，绝不动现有未提交改动）。
2. **ego 登录态迁入一次性授权（关键前置）**：
   - 授权排查并修复 Mini 上 `ego-browser import list` 返回 `profiles: []` 的问题（核查 `ego lite.app` 的 macOS TCC Full Disk Access 权限及是否允许从 Chrome `Profile 2` 导入，或遇 `Chrome Safe Storage` Keychain 弹窗时的一次性放行）；
   - 或授权在 Mini 上落地 `scripts/ego/ensure-login.mjs` 并指定凭据读取源（macOS Keychain 项名 / Google 主账号单点登录策略）。
3. **`dash.3ue.co` 单边迁移授权（批 4 前置）**：
   - 需在确认无任何 `zitie-xcheck` 等共享账号在途任务后，先补测 `dash.3ue.co` 在 ego 的登录态；
   - 明确授权是否将 Semrush / Similarweb 账号从 Chrome **单边迁移**到 ego（并停用 Chrome 端登录），避免双活顶号。
4. **遗留 `dash.3ue.co` 登录态复测恢复条件**：
   - 等待 fleet 单 `2026-12-08T06-12-41-421Z-detach-5f5a327c`（`zitie-xcheck`）退出 `running` 后，执行单条只读探测即可补齐第 6 站结果。

---

## 六、收尾与验收凭据

- **仓库只读保护**：未修改 `/Users/yan/PROJECT/kcsx/macmini/yan-skills` 中任何文件或 git 状态。
- **ego 空间清理**：本单创建的 2 个只读探测空间（`ego-design-login-check` id=259、`ego-design-verify-2`）均已 `finish({ keep: [] })`；最终实测 `listTaskSpaces()` 仅剩他人任务空间 `[{"id":261,"name":"apily models baseline"}]`，本单残留 **0 个**。
- **临时文件清理**：`/tmp/ego-first-design/` 将在本报告写入后立即清空，无本单后台进程遗留。
- **关键实测凭据**：
  - `ego-browser --version`：`ego-browser 0.6.4.31 / chromium 158.0.8127.89 / node v26.13.0`
  - `opencli doctor`：`cliVersion: 2.0.3-yan.1, extensionVersion: 1.7.2, connectivity.ok: true, issues: []`
  - `ego-browser import list`：`{"browser_sources":[{"browser_source":"chrome","display_name":"Chrome","is_default_browser":true,"profiles":[],"source_version":"158.0.8127.36"}],"success":true}`
  - `node --test backlink/tests/vendored-core-sync.test.mjs`：实测 3 pass / 2 fail（9 个导出分叉 + `buildBatchBrowserArgs` 未登记）
  - 延迟基线：`ego-browser nodejs` 空脚本 `213ms`；`opencli browser sessions` `325ms`
  - ego CDP 能力实测：`Network.enable` + `Network.getResponseBody` 成功（`len: 577`）；`Emulation.setDeviceMetricsOverride` 成功（`{w:390,h:844}`）；`page.fetch` 成功（`200, 577 bytes`）；`page.snapshot({scope:"full_page"})` 成功（`1292 chars`）；`Page.getFrameTree` 成功
  - `fleet status | grep zitie-xcheck`：实测全程 `running`（94m0s → 106m46s，最后心跳 `07:59:12Z`）


残留清单：worktree: /private/var/folders/vb/6_47gkbs2_n06pthtx2zlnfr0000gn/T/fleet-readonly-ik54koz1；进程组: 57071
