---
name: opencli
description: 唯一网页自动化与浏览器操作入口（Mac Mini & MacBook 通用）：默认 ego lite 优先（TaskSpace 隔离、后台可并发不抢前台、登录态站点、页面验收、E2E、可信按键/粘贴/IME、性能测量、读控制台、无 API 取数与填表），ego 做不到（Chrome 扩展注入面板、opencli 站点 adapter、未迁入 ego 的 Chrome 登录态）、共享账号配额站或同会话混用链才兜底走 opencli（真实 Chrome）。当用户提到网页自动化、浏览器操作、打开网页、登录后台、抓表取数、填表、页面验收、ego、opencli、标签页被抢、doctor 或 adapter 故障时使用。公开静态文本先用 curl；话题调研交 agent-reach；SEO 与选词决策交 rankup；外链与 Semrush、Similarweb 报表判读交 backlink。
metadata:
  version: "2.1.0"
---

安装前在本机设置 `SKILLS_SOURCE`（仓库来源）和 `OPENCLI_PACKAGE_URL`（OpenCLI 安装包地址）。共享工具地址示例使用 `proxy.example.com` 占位；运行前在本机环境设置 `TOOLS_SHARE_DOMAIN` 为实际服务域名，backlink 脚本也可写入本机 `backlink/.env`。

# OpenCLI（统一网页自动化入口：ego 优先，opencli 兜底）

本 Skill 是全仓库**唯一的网页自动化入口**（Mac Mini 与 MacBook 通用）：默认以 **ego lite** 为主后端，仅在 ego 做不到的能力、共享账号配额站或同会话混用链时兜底走 **opencli（用户本机真实 Chrome + fork 扩展）**。

---

## 一、选后端与三步路由

### 1. 先判要不要开浏览器

- **公开静态文本 / PDF / 扫描件 / 批量爬站**：先用 `curl`、公开 API 或 FxTwitter API（见第八节），不开浏览器。
- **业务分流**：话题调研 → `agent-reach`；SEO 与选词决策 → `rankup`；外链选点、提交闸门与 Semrush/Similarweb 报表判读 → `backlink`。
- **网页版 ChatGPT 问答**：opencli 自带 chatgpt adapter 在新版页面读不到回答，改用 [agent-fleet 执行与运维细则](../agent-fleet/skill/references/operations.md) 的 `fleet web start/say/close/list`（`chatgpt-web-ask.mjs`，用完显式 close）。

### 2. 先查现成脚本或 adapter（跑通即沉淀）

按顺序找：现成项目或 Skill 脚本（`opencli/scripts/`、`rankup/scripts/`、`backlink/scripts/`）→ HTTP API → `opencli <site> <command>` adapter → 现场驱动浏览器。**已有脚本就直接跑，坏了就修脚本，不许绕开重新手点。**

### 3. 选后端：ego 优先，opencli 兜底

| 场景 | 后端 | 要点 |
|---|---|---|
| **ego 能做的一切**（默认优先）：本地/预览/线上页面验收、E2E、可信按键/粘贴/IME、CPU 降速与性能测量、读控制台、公开页抓取、已迁入 ego 的登录态站点、并行多任务 | **ego lite** | 每任务独立 TaskSpace，后台隐藏运行不抢前台、可并发；开跑前调 `scripts/ego/ensure-ego.sh`，报告记 ego 版本；用完 `task.finish({ keep: [] })` |
| **ego 做不到的硬能力**：Chrome 扩展注入面板（如 AITDK 的 `frames` + `eval --frame`）、160+ `opencli <site> <cmd>` 站点 adapter、Chrome 原生窗口/扩展运维 | **opencli**（真实 Chrome） | 走本机 Chrome + fork 任务组扩展；开页前先按身份建组，收工关页和组 |
| **共享账号配额站**（Semrush / Similarweb / `*.proxy.example.com`）、**尚未迁入 ego 的 Chrome 登录态**、**同会话混用链**（同一任务链中途依赖 Chrome 扩展或未迁移步骤） | **opencli**（真实 Chrome） | 配额站严禁 Chrome 与 ego 双活顶号；代码层已对共享账号硬钉 `opencli`；开工前必跑 `scripts/pressure.mjs` |
| **禁区** | 不用 Playwright、Firefox/Nightly、agent-browser 或 headless 沙箱浏览器 | 只有用户明确点名时才用 |

**验收三铁律**：① 按上表选 ego 优先或 opencli 兜底，不用沙箱浏览器；② 固定验收做成脚本，stdout 只输出摘要，截图落盘（通用验收入口 [`scripts/accept.mjs`](scripts/accept.mjs)）；③ 能力缺口必须明说（如 opencli 2.0 无 `viewport` 子命令且 `console` 读不到时标明 `consoleCaptureSupported:false`，外域仅检测不声称阻断）。详见 [`references/browser-driving.md`](references/browser-driving.md#验收三铁律)。

外站瞬时失败：同 URL 隔约 5 秒重试，最多 5 次；仍失败标「无法验证」，继续其他项。

---

## 二、开工前自检（双后端）

- **ego 后端（Mini & MacBook）**：先跑 [`scripts/ego/ensure-ego.sh`](scripts/ego/ensure-ego.sh)（没跑就后台拉起并把前台还回去，输出 JSON 含 ego 版本；Mini 由 LaunchAgent `dev.ego-ensure` 常驻）。ego 自动更新后跑 `scripts/ego/probe.sh` 自检，报告记录 ego 版本。
- **opencli 后端**：仅 `COOKIE` / `INTERCEPT` / `UI` adapter 和 `opencli browser *` 需要 `opencli doctor` 绿（`PUBLIC` / `LOCAL` 与 `opencli list` 不需要）。2.0 返回结构化 JSON 信封，核对 `ok: true`、`daemonRunning`、`extensionConnected`、`connectivity.ok`、`data.extensionVersion >= 1.7.0`、`extensionOutdated: false` 与 `issues: []`（**不要只匹配 1.x 的 `[OK]` 文案**）。
  - 行为与本文档不符（如抢焦点、`frames` 静默返回 `[]`）先查 `extensionVersion`：必须用我们 fork 的扩展（`example-owner/OpenCLI`），移除或停用 Chrome 应用商店版；改过扩展源码后要在 `chrome://extensions` 点 **reload**。
  - 排障第一步永远是 `npm ls -g @jackwener/opencli` 确认是发布版还是本地 link。`daemonRunning: true` + `extensionConnected: true` 但 `connectivity.ok: false` 说明坏在命令路径，重启守护进程通常无用。详见 [`references/troubleshooting.md`](references/troubleshooting.md) 与 [`references/our-fork.md`](references/our-fork.md)。
- **配额站开工前必跑**：`node <opencli-skill-dir>/scripts/pressure.mjs --tool semrush`（同时检查 Chrome 标签页、OS 工具锁与 `ego oc:` 空间数；`unknown` 表示无法读取会话列表，不能当作零占用）。

---

## 三、统一会话、锁与不抢焦点纪律

### 四条会话法律（双后端统一，完整实测见 [`references/session-laws.md`](references/session-laws.md)）

| # | 法律 | 要点 |
|---|---|---|
| 1 | **一任务一独立空间 / 会话名** | ego 用独立 TaskSpace（core 统一加 `oc:<session>` 前缀防撞用户空间）；opencli 每任务、每个 Chrome 身份先建一个组，组内每页用不同 `--session <name>` |
| 2 | **一个 opencli 会话只拥有一页** | 用新会话在原组内执行 `tab new`；`tab select` 只可选当前会话自己的页 |
| 3 | **绝不硬编码会话名，且 Bash tool 禁止 `$$`** | JS 用 `defaultSession(base)`；Bash 用 `source scripts/session.sh && S=$(oc_session <base>)`。`$$` 在 Bash tool 每次调用都变，守卫会直接拒绝 3–6 位数字结尾的名字 |
| 4 | **并发前先开齐句柄，用完必须归还** | 并发循环前先建齐空间/会话；ego 在 `finally` 调 `await task.finish({ keep: [] })`（不碰用户空间），opencli 在 `finally` 关闭各会话和弹窗，再执行 `group close`；父级用 `snapshotSessions()` + `reconcileSessions(before, { prefix })` 按前缀差集回收 |

**OpenCLI 开页硬规则**：先用 `opencli profile list` 确认身份，设置 `OPENCLI_PROFILE` 和带身份前缀的 `OPENCLI_GROUP`，执行 `group open` 后才开标签或运行浏览器型 adapter。跨身份操作分别建组、分别关闭。组提示剩余页面时，按返回的标签 ID 检查和关闭，再重试关组。

**注意服务端会话状态**：所有会话共享同一 Profile 登录身份，若站点把「当前选中项目/国家」存在服务端（切换目标时 URL 不变），并行前必须先验证。

<a id="专用窗口与可见性"></a>
### 不抢焦点与窗口模式

- **ego**：经 `scripts/ego/ensure-ego.sh` 后台隐藏运行，页面恒 `visible`、支持可信输入且不抢前台；仅人机移交时调 `task.handOff()`。
- **opencli 2.0**：`--window` 仅接受 `dedicated` / `background` / `foreground`（1.x 的 `active`/`isolated` 与 `window status|relayout` 等已移除，历史记录见 [`references/field-notes.md`](references/field-notes.md#20-变更与-1x-历史细节原-skillmd-归档)）。

| opencli `--window` | 行为与默认值 | 适用场景 |
|---|---|---|
| `dedicated` | **adapter 默认；`opencli browser` 须显式指定**（或设 `OPENCLI_WINDOW=dedicated`）。不抢焦点在非主屏自动避让网格开独立窗口，页面 `visible` | opencli 兜底下的页面渲染、截图、懒加载报表、可信输入与多开 |
| `background` | 后台容器窗口，不抬窗不抢焦点；页面可能 `hidden` | 仅取数、不需要页面真渲染或可信输入 |
| `foreground` | 抬起窗口并切走活动标签页（`opencli browser` 未传 `--window` 时的默认值） | **仅限**必须人机介入的节点，其他情况禁止使用 |

- `PUBLIC` / `LOCAL` 策略命令不接受 `--window`（加了报 `unknown option`）。
- **临时保活（opencli）**：会话默认空闲 10 分钟自动回收；需要挂页时用 `--keep-alive` 或 `OPENCLI_BROWSER_IDLE_TIMEOUT=<正整数秒>`（2.0.3 不接受 `never`），用完逐个 `close`（2.0 已移除 `cleanup`）。**子 agent 默认不得保活，须 brief 明确授权并在报告写明会话名与原因。** 查窗口与残留用 `opencli browser sessions`、`opencli browser chrome call windows.getAll '[{"populate":true}]'` 与 `scripts/orphan-windows.mjs`。

### 配额站例外（固定会话 + 跨后端禁双活）

Semrush / Similarweb / `*.proxy.example.com` 等共享账号配额站留在 **opencli**：使用固定站点会话名（`sessionForUrl` / `oc_session_for`），单次访问走 `openAndExtract` 原子序列，整轮采集持有 `<user>-tools-share-<tool>.lock`，顺序采集落盘后分析只读文件。**严禁 Chrome 与 ego 同时打开同一共享账号**（避免顶号与突破同时 load 上限）。撞上限第一动作是 `close`；导航超时先在原会话 `extract` 探活。详见 [`references/field-notes.md`](references/field-notes.md#配额站实测与操作细节)。

---

## 四、脚本开发与双后端核心（`opencli-core.mjs`）

### 双后端路由契约（`scripts/opencli-core.mjs` + `scripts/ego-backend.mjs`）

- 环境变量 `OPENCLI_BACKEND=auto|ego|opencli`（默认 `auto`）或调用参数 `options.backend`。
- `batchBrowser` / `openAndEval` / `openAndExtract` / `runBrowserScript` 在满足以下条件时走 ego 单进程编译执行（`compileEgoBatch`，空间名 `oc:<session>`，逐步校验 URL 在白名单内，全部成功后自动 `finish({ keep: [] })`）：
  1. 调用方显式声明 `egoEligible: true` 且提供 `egoAllowedHosts` 白名单（未配置 `TOOLS_SHARE_DOMAIN` 时仅放行已审计公开域与 loopback）；
  2. 步骤仅含 `open`、`wait(seconds)`、`eval`（无 `frame`）；
  3. 导航前探活 ego 服务可用（不可用时在导航前安全回退 `opencli`，日志记 `fallbackReason: 'ego-unavailable'`）。
- **两条安全铁律**：① 共享账号站（`semrush.com` / `similarweb.com` / `dash|sem|sim.<TOOLS_SHARE_DOMAIN>`）即使传 `OPENCLI_BACKEND=ego` 也强制留在 `opencli`（`fallbackReason: 'shared-account'`）；② **ego 一旦开始执行，失败后绝不回退重放 opencli**（防重复副作用，错误对象带 `egoSpaceId` 供排查）。

### 硬规则：跑通即沉淀成脚本

现场驱动浏览器最贵，**同一条链路绝不允许手工走第二遍**：
1. 满足任一条即沉淀：会再跑、换参数要重跑、驱动超约 5 步、同类命令手敲 ≥ 2 次。
2. 整理成参数化 `.mjs`（用 `try/finally` 释放 TaskSpace 或会话），头部写清用途、参数、登录态依赖、已知坑与验证日期：SEO 取数归 `rankup/scripts/`，外链与竞品归 `backlink/scripts/`，通用站点能力写 adapter 或放本 Skill `scripts/`，单项目专属放 `<project>/.rankup/scripts/`。
3. 写完必须用真实参数跑通一次；**交付报告必须含「## 沉淀的脚本」一节**（写脚本路径与验证命令，无则写理由），缺此节判未完成。

---

## 五、登录态与免手动接管

严格遵守全局 `AGENTS.md §0`（用户无法动手操作）：
- **登录过期 / 缺凭据 / 要点按钮**：先用 check/ensure 登录脚本（如 [`scripts/webcafe-ensure-login.mjs`](scripts/webcafe-ensure-login.mjs)）加密码管理器或 Google SSO 自动填点；ego 复用已登录 Profile（或经授权做 `ego-browser import`）。脚本做不到时，写明具体卡点交回派单方修脚本，**绝不在回复或报告里让用户点、登录、复制或填表**。
- **确需本人过闸的安全节点（CAPTCHA、短信验证码、通行密钥、付款确认）**：把前面所有能自动完成的步骤做完，只把最后一下留给本人——ego 调 `await task.handOff()`，opencli 用 `--window foreground` 指明当前标签页与单步动作，不甩整套 SOP。

---

## 六、现场驱动速查（ego 与 opencli 2.0 兜底）

### ego lite 精简范式（默认优先）

首次编写或 ego 自动升级后，先执行 `ego-browser skill` 读取当版本 API 指南。最小骨架：

```js
// ego-browser nodejs < script.js
const task = await taskSpace("oc:task-name");
try {
  const page = task.page("p1");
  await page.goto("https://example.com/");
  const snap = await page.snapshot({ scope: "full_page" }); // @N ref
  const data = await page.evaluate(() => document.title);
  await page.screenshot({ path: "/tmp/example.png" });      // 必须绝对路径
  console.log(JSON.stringify({ data, snapLen: snap.length }));
} finally {
  await task.finish({ keep: [] });
}
```

四条必记坑：① ego 内置 Node **不继承 shell `process.env`、不走 shell cwd、调 `child_process` 报 `ERR_UNKNOWN_ENCODING`**——主流程留在系统 Node，把纯浏览器步骤与输入序列化喂给 `ego-browser nodejs`；② `screenshot` / `download.saveAs` / `page.fetch(..., { saveAs })` 路径必须绝对路径；③ `keyboard.paste` 会临时写系统剪贴板再复原（纯文本优先 `fill`/`insertText`，断言要等文本落页）；④ **严禁全 Profile 清 cookie / cache**（遵守 ego `clearing-state` 红线）。

### opencli 2.0 兜底范式

- **先发现 adapter（不背命令表）**：`opencli list [query]` / `opencli list --site <x>` / `opencli <site> --help`。看 `strategy`：`PUBLIC`/`LOCAL` 纯本地不走浏览器；`COOKIE`/`INTERCEPT`/`UI` 走 Chrome。同站批量调 adapter 一律传 `--site-session persistent` 复用单标签页；常用标志 `-f json|table|csv`、`--trace retain-on-failure`、`-v`、`--keep-tab`。
- **最小浏览器闭环**：

```bash
opencli profile list
export OPENCLI_PROFILE=company
export OPENCLI_GROUP=company-pricing-$(uuidgen)
S=recon-pricing
opencli browser group open "$OPENCLI_GROUP"
opencli browser --session "$S" --window dedicated open "https://example.com/pricing"
opencli browser --session "$S" state             # 带 [N] ref 的预算感知快照
opencli browser --session "$S" click 7
opencli browser --session "$S" wait selector "[data-loaded]" --timeout 15000
opencli browser --session "$S" state             # 页面变了必须重新 state
opencli browser --session "$S" close
opencli browser group close "$OPENCLI_GROUP"
```

- **四条心智模型**：① `<target>` 接受数字 ref 或 CSS（多匹配配 `--nth`）；② 按信封 `match_level`（`exact`/`stable`/`reidentified`）判断可信度；③ 先要紧凑输出（`state`、`network` 预览后再 `--detail`）；④ 失败按 `error.code` 分支，不匹配报错文案。
- **三条常违规则**：动手前先 `state`/`find`；页面变了必须重 `state`；`eval` 仅用于读取并一律包 IIFE（跨调用上下文持续），写操作用 `click`/`fill`/`type`/`select`/`keys`。
- **跨源 iframe / 扩展注入面板（如 AITDK）**：`frames` 列出索引、`eval --frame N` 读写（需扩展 ≥ 1.7.0）；扩展热键用 `eval` 派合成 KeyboardEvent，React 按钮派 pointer/mouse 完整序列，**恢复面板用 toggle 绝不 reload**。详见 [`references/browser-driving.md`](references/browser-driving.md#oopif)。
- **直发 CDP**：opencli 2.0 无 `cdp`/`viewport` 子命令，需要时用 `node scripts/cdp.mjs <会话名> <CDP方法> [JSON]`（`--run <脚本.mjs>` 维持视口，先用 `--window dedicated` 建会话）；CPU 降速、IME、控制台直接走 ego。1.x `batch` 与实验 `auto` 说明见 [`references/field-notes.md`](references/field-notes.md#20-变更与-1x-历史细节原-skillmd-归档) 与 [`references/model-driven.md`](references/model-driven.md)。

---

## 七、取数落盘、观测与排障

### 取数顺序与落盘

1. **接口优先**：`page.fetch`（ego）或 `network` → `--detail <key>`（接口比 DOM 可靠）。
2. **`extract` / `eval`**：长文按 `next_start_char` 游标循环，定点数据用 `eval`。
3. **先找免费导出按钮，滚动抓表是兜底**：警惕三坑——同名控件（付费配额 vs 免费导当前页）、同工具不同报表导出模型不同、导出触发器是 `<svg>` 需 `closest('button,[role=button],a')` 且轮询等待异步挂载。
4. **落盘不留下载目录**：ego 可用 `waitForEvent("download")` + `download.saveAs` 或 `page.fetch(..., { saveAs })`；通用页内回传首选本地接收端 `node <opencli-skill-dir>/scripts/receiver.mjs --root . --out data/<主题>/raw`（端口按项目派生、占用即崩，**不要每次重写接收端**）。详见 [`references/data-extraction.md`](references/data-extraction.md)。

### 观测与排障

- **统一访问日志**：`opencli-core.mjs` 双后端统一写 `~/.opencli/logs/site-access.jsonl`（记录 `backend`、`fallbackReason`、`degraded_kind`、`script`/`tag`），复盘用 `node <opencli-skill-dir>/scripts/access-report.mjs --since 2h | --suspicious | --degraded`。
- **opencli 守护日志**：读 `~/.opencli/logs/{errors,commands,extension,daemon}.log` 或 `curl -H 'X-OpenCLI: 1' http://127.0.0.1:19825/logs`（必须带请求头）。

| 症状 | 排障入口 |
|---|---|
| ego 未启动、抢前台、自动更新后异常 | 跑 `scripts/ego/ensure-ego.sh` 与 `scripts/ego/probe.sh`；用 `oc_ego_spaces` 查 `oc:` 空间残留 |
| `opencli doctor` 红、`session_not_found`、守护/扩展异常 | [`references/troubleshooting.md`](references/troubleshooting.md)；用 `scripts/daemon-restart-safe.mjs` 等扩展定时重连并验证 `doctor` |
| 读回的页面不是目标页 | 先查 TaskSpace / 会话撞名，见 [`references/session-laws.md`](references/session-laws.md) |
| 同一会话连续超时（疑似原生 alert 锁死） | 看 `access-report.mjs --suspicious`，按 [`references/field-notes.md`](references/field-notes.md#原生对话框与观测记录) 先 `close` 脱困 |
| `selector_not_found` / `stale_ref` / 跨源 iframe 读错 | [`references/browser-driving.md`](references/browser-driving.md#troubleshooting) |
| `opencli <site> <cmd>` 因站点改版失败 | `--trace retain-on-failure` 取证，按 [`references/adapters.md`](references/adapters.md) 自修复（最多 3 轮） |

**adapter 自修复硬停条件**：`AUTH_REQUIRED`（先走第五节自动登录脚本，做不到交回派单方）、`BROWSER_CONNECT`（跑 `doctor` 排查桥）、验证码 / 限流。**「空」不等于「坏」**：`EMPTY_RESULT` 可能是反爬降级或 HTTP 200 空体，换词核实再修。

---

## 八、X 搜索与免费原帖追溯

读 X 链接首选 FxTwitter 公共接口（免登录、免密钥）：把 `x.com` 换成 `api.fxtwitter.com`。
- 帖子（正文、浏览、点赞、收藏、媒体地址）：`https://api.fxtwitter.com/2/status/<帖子ID>`
- 用户资料：`/2/profile/<用户名>`；最近发帖：`/2/profile/<用户名>/statuses`
- 搜索：`/2/search?q=<关键词>`（支持 `from:用户名` 等）；评论：`/2/search?q=conversation_id:<帖子ID>`
- 发到 Telegram/Discord 时把链接改成 `fxtwitter.com/...` 可正常预览。限制：抓不到转推、热门趋势仅美国区、不能发帖。

脚本入口：
- `node scripts/x-research.mjs read POST_URL --depth 1`：走 FxTwitter API 读帖子及父帖/引用帖（`depth` 默认 0 最多 3，遇错即停）。
- `node scripts/x-research.mjs search 'QUERY' --scrolls 0`：真实浏览器搜索页只读 DOM（默认 1 屏最多滚 3 次，不能规避账号限速，勿对受限账号连续跑）。离线检查：`node tests/x-research.test.mjs`。

---

## 九、自带脚本、参考文件与安装更新

### 自带脚本

| 脚本 | 作用 |
|---|---|
| `scripts/ego/ensure-ego.sh`、`probe.sh` | ego lite 常驻（`--install` 装 LaunchAgent `dev.ego-ensure`）、不抢前台拉起、输出版本号；升级后跑 `probe.sh` 自检可信输入/IME/CPU 降速/控制台 |
| `scripts/ego-backend.mjs` | 双后端纯函数路由（`resolveBackend`）与 ego 单进程批编译（`compileEgoBatch`），硬钉共享账号在 opencli |
| `scripts/opencli-core.mjs` | JS 统一封装：`defaultSession` / `sessionForUrl` / `guardSessionName`、`opencli`、`batchBrowser` / `openAndEval` / `openAndExtract` / `runBrowserScript`（按工作流走 ego 或 opencli 2.0）、`sequentialCrawl`、`reconcileSessions`、`detectDegradation`、`sleepStep` |
| `scripts/session.sh` | Bash 侧会话助手：`oc_session`、`oc_session_for`、`oc_guard_session`、`oc_ego_spaces` |
| `scripts/accept.mjs` | 通用多宽度页面验收入口（摘要输出、截图落盘、能力缺口显式标记） |
| `scripts/cdp.mjs` | opencli 2.0 直发 CDP 工具（`--run <脚本.mjs>` 进程内维持视口/输入） |
| `scripts/pressure.mjs` | 配额站开工前体检（Chrome 标签页 + OS 工具锁 + `ego oc:` 空间数；退出码 0/2/3/4；陈旧锁只报不删） |
| `scripts/receiver.mjs` | 本地 `127.0.0.1` 数据接收端（端口按项目根派生、占用即崩、`/ping`、`/script`） |
| `scripts/access-report.mjs` | 复盘 `site-access.jsonl`（路由、p50/p95、调用方、`backend`、`--suspicious`、`--degraded`） |
| `scripts/daemon-restart-safe.mjs` | 安全重启 opencli 守护进程（有任务在跑时拒绝、重启后验桥并按需唤醒 SW） |
| `scripts/orphan-windows.mjs` | 只读诊断 Chrome 空白窗口残留（分类 `held` / `untracked`，不关窗） |
| `scripts/webcafe-ensure-login.mjs` | `new.web.cafe` 自动登录保活脚本模板（Google SSO 自动点） |
| `scripts/appfigures.mjs`、`x-research.mjs` | Appfigures 应用概览 / X 帖子追溯与搜索 |
| `tests/*.test.mjs` | 离线单测（路由、ego 不可用回退、不重放、配额站、pressure、degradation、x-research 等） |

### 参考文件

| 文件 | 什么时候读 |
|---|---|
| [`references/ego-migration-design-2026-12-08.md`](references/ego-migration-design-2026-12-08.md) | 查 ego vs opencli 能力对照、脚本盘点与分批迁移方案 |
| [`references/session-laws.md`](references/session-laws.md) | 会话/标签页出问题、多 agent 并行开工前 |
| [`references/browser-driving.md`](references/browser-driving.md) | 现场交互命令表、目标契约、跨源 iframe（`#oopif`）、验收三铁律 |
| [`references/data-extraction.md`](references/data-extraction.md) | 无 API 后台取数与本地接收端落盘 SOP |
| [`references/adapters.md`](references/adapters.md) | 编写或自修复站点 adapter |
| [`references/troubleshooting.md`](references/troubleshooting.md) | `doctor` 红、守护进程/扩展桥故障 |
| [`references/drivers.md`](references/drivers.md) | 为什么用 ego 优先 + opencli 兜底、不用其他 driver |
| [`references/our-fork.md`](references/our-fork.md) | fork 与上游差异清单 |
| [`references/field-notes.md`](references/field-notes.md) | 1.x 移除子命令归档、配额站实测细节、原生 alert 与观测记录 |

### 安装与更新

```bash
# Skill 本体
npx skills add $SKILLS_SOURCE --skill opencli -g -y
npx skills update opencli -g -y

# ego lite（Mini & MacBook 已装）：首次或重装后启用常驻与自检
bash scripts/ego/ensure-ego.sh --install
bash scripts/ego/probe.sh

# OpenCLI 2.0 兜底（CLI + 扩展都须装 example-owner/OpenCLI Release，移除商店版）
npm i -g "$OPENCLI_PACKAGE_URL"
# 解压 opencli-extension-v*.zip → chrome://extensions 开启开发者模式加载已解压扩展（改动后点 reload）
opencli doctor
```
