# 纪律五：浏览器与取数（全文）

> 入口在 [`discipline.md`](../discipline.md) 五，那里只留一句规则；本文件是全文。

浏览器窗口默认只落副屏/虚拟屏并自动铺开（无副屏才回主屏），规则见 [opencli Skill](../../../opencli/SKILL.md#专用窗口与可见性)；不要因窗口池满就提前排队等槽位，实际收到 `dedicated-pool-exhausted` 后再等，也不要改用 Playwright 类沙箱浏览器。

要登录态的浏览器动作用 OpenCLI 驱动用户本机的 Chrome（dedicated 窗口）；自己项目的本地或预览页面验收用 ego lite（分工见 [opencli Skill「选后端与三步路由」](../../../opencli/SKILL.md#一选后端与三步路由)）；沙箱浏览器（Playwright / agent-browser / headless）仍禁止。
唯一例外：Claude 桌面 app 内置浏览器（`mcp__Claude_Browser__*`）仅供 Claude 主线程只读查看公开页面（SERP、竞品首页、自己的站）；Codex 与脚本在登录态、配额站（Semrush、Similarweb、GSC、ChatGPT 探针等）仍只用 opencli，本地或预览页用 ego lite，SERP 顺序见 [取数路线](../seo-serp.md#serp-取数路线)。
沙箱没有用户的 cookie：要登录的目标要么跳登录页，要么以匿名身份返回看起来正常但内容不同的结果（配额更低、字段更少、国家库不同），会伪装成「这个工具没有这项数据」，真相是「你没登录」。公开搜索须显式指定地区与语言。

**登录态 / 配额的「用户的浏览器」必须由 `opencli` 驱动**，Claude in Chrome（`claude-in-chrome`）等虽然技术上也能操作用户已登录的真实浏览器，但不能替代它：`opencli` 有 adapter 编写与自修复（见下表 `adapters.md`）和会话/租约管理，探路时摸清的页面结构、点击路径、字段名与坑，收工能沉淀成可复用的 adapter 或脚本并登记进 `registry.md`；用其他工具操作不产出任何可复用的东西，下次同类目标要从零再踩一遍。
调研阶段与执行阶段同样适用：判断一个需要登录态的目标能不能做（有没有表单、几步、要不要审核）属于调研，真正去点、填、提交属于执行，两者只要落在需要登录态的页面操作上就都走 `opencli`。

未安装：`npx skills add $SKILLS_SOURCE --skill opencli -g -y`。

**反过来同样是硬规则**：目标平台有 API 或 CLI、且本机已有凭据能证明（`wrangler whoami`、`gh auth status` 一类给出肯定结果的命令），一律走 API/CLI，禁止开浏览器去后台点。只有两种例外，且只做那一步就退回 API：API 确实不覆盖某个操作；或需要一次性 OAuth / App 安装授权（只能由用户本人在浏览器点一次，例如给 GitHub org 装 Cloudflare 的 Workers & Pages GitHub App）。例：Cloudflare Workers Builds 的 Git 集成全程走 Cloudflare API（服务查询 → 仓库连接 → 建窄权限 build token → 建 trigger → 写构建环境变量），唯一仍需人工点一次的是 GitHub App 装到 org。判断该不该开浏览器先自问：有没有对应的 API 端点或官方 CLI 子命令、本机凭据够不够权限——够，就不是登录态问题。

| 你要做什么 | 读 `opencli` Skill 的 |
|---|---|
| 会话命名、标签页归属、「我的页面被抢了」 | `references/session-laws.md` |
| 点击/填表/等待/读取/截图 | `references/browser-driving.md` |
| 取数与导出物落盘 SOP（本地接收端、等齐、归并、manifest） | `references/data-extraction.md` |
| adapter 编写与自修复 | `references/adapters.md` |
| `doctor` 红、桥接坏了 | `references/troubleshooting.md` |

### 五条最常被违反的

1. **一个会话一个标签页，N 个页面就要 N 个会话名。** 同名会话共用同一个标签页，「标签页被别人抢了」只有这一个成因，且全程零报错。
2. **不硬编码通用会话名，也不在 Bash tool 里用 `$$`。** `$$` 在 Claude Code 的 Bash tool 里每次调用都变，`open` 和 `eval` 的会话名对不上，`eval` 对着空白页执行（实测一个探针产生 14 个会话、14 个标签页）。用描述性字面常量，或把 `S=$(uuidgen | cut -c1-8)` 存进文件再读回。
3. **显式加 `--window dedicated`（只取数用 `background`），不用 `foreground`。** 2.0 起 `opencli browser` 不传 `--window` 默认 foreground，会抬起窗口、切走用户正在看的标签页，只有需要用户亲自过验证码时才用；`isolated` 已在 2.0 移除。窗口取值见 opencli Skill 的窗口表。
4. **用完 `opencli browser <session> close`；sub agent 退出前必须显式关。** 崩溃不会自动清理，残留会话在用户 Chrome 里看起来就是别人正在做的活儿。
5. **社区采集（Reddit / X / 小红书）动用户浏览器前先取得本轮同意；采集失败禁止循环回首页重来。** `agent-reach` 对这三个平台的 `active_backend` 就是 OpenCLI，「用 agent-reach」与「借用户的 Chrome」是同一件事，派 sub agent 时要说破。实测一个采集脚本搜索步失败后反复导航回 reddit.com 首页，用户看到自己的标签页在刷新，两次叫停。零登录态替代：HN 与三引擎下拉是纯 HTTP；Reddit 公开内容走 Jina Reader 读 `old.reddit.com` 搜索页或 redlib 镜像（直读 reddit.com 会 403）；B 站 `bili-cli`、YouTube `yt-dlp`、V2EX 公开 API、GitHub `gh` 都不碰浏览器。用户明确不许碰浏览器时，报告写「X 平台按用户指示跳过」，不换个脚本再试。

### 抓到的数据不许留在下载目录

首选本地接收端（页面 `fetch` POST 到只监听本机回环地址的服务，直接写进项目目录），退路才是下载目录 + 落盘脚本。接收端端口不能写死：端口被另一个任务占用时常见的后台常驻写法会静默失败，页面的 `fetch` 照样返回 200，数据打到了另一个项目的接收端。落盘脚本属于项目侧，固化进 `<project>/.rankup/scripts/` 并登记到 `INDEX.md`。
