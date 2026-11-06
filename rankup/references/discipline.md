# 纪律、红线与事故复盘

**章节导航**

- [一、执行纪律：全权委托](#一执行纪律全权委托)
- [二、红线：先查脚本清单，禁止重造轮子](#二红线先查脚本清单禁止重造轮子)
- [三、配额前置检查：花配额之前的第一个动作](#三配额前置检查花配额之前的第一个动作)
- [四、脚本没有登录态而用户浏览器有：把请求发进浏览器，不要抠 cookie](#四脚本没有登录态而用户浏览器有把请求发进浏览器不要抠-cookie)
- [五、浏览器与取数：规则在 opencli Skill，这里只留判据](#五浏览器与取数规则在-opencli-skill这里只留判据)
- [六、数据面板（Semrush / Similarweb）：先查能力表，再决定开不开浏览器](#六数据面板semrush--similarweb先查能力表再决定开不开浏览器)
- [七、兄弟 Skill：本机装着几十个，能用的只有一小半](#七兄弟-skill本机装着几十个能用的只有一小半)
- [八、已证实的高频错误（禁止再犯）](#八已证实的高频错误禁止再犯)
- [九、静默收尾动作：焊进命令，不要交给人记](#九静默收尾动作焊进命令不要交给人记)
- [十、接入看板与线上实测口径](#十接入看板与线上实测口径)
- [十一、令牌统一放 Skill 根目录的 .env](#十一令牌统一放-skill-根目录的-env)
- [十二、完成标准](#十二完成标准)
- [十三、rankup check 与 rankup review 的边界](#十三rankup-check-与-rankup-review-的边界)
- [十四、占位红线（段 3 / 段 4 / 段 5）](#十四占位红线段-3--段-4--段-5)
- [十五、面板与网页操作「对不上」时的回流：先分诊，确认是漂移才改原文档](#十五面板与网页操作对不上时的回流先分诊确认是漂移才改原文档)
- [十六、组件库红线（段 3 / 段 4）：UI 只准来自组件库，不许自己造控件](#十六组件库红线段-3--段-4ui-只准来自组件库不许自己造控件)
- [十七、IndexNow 发布推送](#十七indexnow-发布推送)
- [十八、ID / token / 密钥等标识符禁止从截图或记忆中抄录](#十八id--token--密钥等标识符禁止从截图或记忆中抄录)
- [十九、驱动浏览器等待第三方页面渲染：一条判断链，不是一条规则](#十九驱动浏览器等待第三方页面渲染一条判断链不是一条规则)
- [二十、省 token 工作流](#二十省-token-工作流)
- [二十一、禁止建设中内容与功能区域](#二十一禁止建设中内容与功能区域)

这份文件是 `SKILL.md` 3.0 从主文件里搬出来的「怎么干活」那一层：执行纪律、红线判定顺序、
配额、浏览器与取数、落盘、令牌、完成标准，以及每条规则背后的事故。主文件只留路由与七段硬规则，
**遇到「这么做对不对」的问题来这里查，遇到「该做什么」回主文件查。**

每条规则都带「为什么」。没有为什么的规则会在第一次不方便时被绕过。

---
## 一、执行纪律：全权委托

**在用户当前任务范围内全权执行，沿用已有授权；调用技能不扩大任务范围。用户明确的先审批、只规划、不提交等限制始终有效。**

### 任务验收与探索终点

多阶段调研、狭窄修复或“优化”任务开工时，从 brief 提取问题、允许动作、交付与足够的完成证据；可推断的直接采用默认值。每轮探索对应未解决问题，复用已有有效证据；新机会只记候选。达到本次验收后收口；新反证或同根因验收失败继续调查。交付覆盖问题，无关旧待办不加入完成条件，未验证项明确标出。

### 主 Agent 与子 Agent 分工

| 情况 | 谁执行 | 交付方式 |
|---|---|---|
| 只有一个简单查询或检查 | 主 Agent 直接做 | 保留来源和结果，自己判读 |
| 步骤前后依赖，必须串行 | 主 Agent 可以全程做 | 上一步结果作为下一步输入，不为每一步另派 Agent |
| 多个独立问题适合同时调研 | 主 Agent 按可用并发派子 Agent | 每个子 Agent 负责一个边界清楚的任务；主 Agent 收齐证据、处理冲突、统一结论并回写 `.rankup/` |

委派前先判断预计节省的工作是否大于派单和收回成本；小查询优先现成脚本或同一 Agent 批量取数，遵守用户及平台的委派限制。

### 独立取数编排

需要多个读数时，先复用有效结果，再区分结果依赖、共享状态与独立只读。独立只读调用可批量并行；依赖结果、写入、共享浏览器或配额冲突的调用顺序执行。逐项判读成功与失败；完成时必要读数齐全，缺口明确，避免重复占用付费源或会话。

### 子任务交付与收回

派单带必要目标与背景、约束、可用工具及要加载的 Skill、责任文件、证据口径、交付位置与格式；调研补目标市场和取数动作。哥飞任务读取官方总入口与专用 Skill。复用现有代理线程，遵守单写入者约定，不重复调用同一付费接口或占用同一浏览器会话。收回时主 Agent 消化来源、产物与未验证项，核对关键依据，整合冲突后给统一结论；仅“已启动”不算交付。当前约束不允许委派时，由主 Agent 推进可执行部分。

### 模型档位与外部模型：往哪派

这一节管「派给哪个模型或工具」，和上一节「主 Agent 要不要拆子 Agent」是两个独立的判断轴，两个都要过。

- **Haiku 档位与 `executor-haiku` 已停用（2026-09-26）**：原来派 Haiku 的机械任务（翻译、跑固定命令、调 API、格式转换、照单改文件）按全局 `CLAUDE.md` §2 与 `/agent-fleet` 的路由派给第三方模型（编码与数据整理 `fleet code`，文案与翻译 `fleet copy`），派单方自己核一眼产物，不再另派 checker。
- **第三方模型失败时**（402、登录失效、模型被拒，或产物为空、含裸 tool-call 控制 token、verdict 为 `suspect`/`fail`）：先诊断，**最多重试一次**；仍失败就**停下并如实告知用户**，由用户决定充值或改派。**不许静默改派 Claude subagent**；Claude subagent 也不得再派 Claude subagent；不设轮数、上下文、时长或预算上限。
- **自动化流程里的判断节点**（分类、路由、是非判断、打分、结果成败判定、浏览器下一步点哪个）优先用 `agent-fleet judge --model jev`（Typesafe JEV，key 在环境变量 `TYPESAFE_API_KEY`）：它只吃 state 加类型化问题，不生成文本、不能写代码或做总结，按字面判断、不推断意图，置信度低时转回 Claude 或人工。
- **编程类任务**（写脚本、加功能、修 bug、补测试）默认派 `fleet code`（本机 Codex `gpt-6-sol`），拿不准按常规开发处理；具体模型名、命令参数、回退顺序与验证方式以 `/agent-fleet` 当前文档为准，这里不重复。只有建站的设计与视觉交互、3D 与游戏、复杂脚手架或多模块架构、深度架构重构、不可逆或安全敏感的改动，才归 Claude（`executor-sonnet` 起步，风险明显更高再上 `executor-opus`/`executor-fable`），并遵守全局 §3 的执行纪律。

### 全量执行，不问不等

| 规则 | 为什么 | 反面教材 |
|---|---|---|
| 当前目标、必要依赖、本次引入的问题和阻碍验收的同根因问题——**全部做完**；无关旧待办与新机会只记录 | 这个 Skill 的用户不是在试探，是在执行；问一遍等于白白多一轮对话 | 「还有几项待办未处理，需要我继续处理吗？」 |
| **不重复索要已有授权**。普通细节自主判断，范围内问题直接修；必需信息无法获取或推断时才询问 | 请示的成本是用户切回来看、理解、回复、你再继续的整条链路 | 「发现 key 是错的，要不要我修？」 |
| 必要依赖不截断：沿当前目标的因果链完成；无关任务不加入完成条件，调查任务以调查结果为终点 | 截断让用户变成人肉任务队列 | 修了 key，发现脚本有 bug，汇报 bug 然后等用户说「修一下」 |

### 测试身份与登录通路

需要登录态的验收、E2E 或线上测试，开工先读项目索引的「项目概要」、派单包（dispatch-kit）与项目记忆；已有测试身份就直接用，不向用户重复索要。用户在对话里新给的测试身份，立即将身份标识与受控存储位置写入项目索引「项目概要」、派单包与用户记忆，之后不再问；密码、验证码、token 等秘密只经受控存储与进程通道使用，不写入这些记录。

缺登录通道不等于缺输入：在已有授权与真实访问控制内，先穷尽项目取 token 脚本及其依赖配置、已授权云账号与跳板或 SSM 通路、项目文档的 admin 入口说明、此前报告里已验证的做法；能修复的通路自行打通，将命令与依赖位置（不含秘密）写回项目派单包。只有确实需要用户本人才能取得的新权限，例如本人接收的短信验证码、本人才能开通的权益，才作为「需要用户」上报，写明确切缺口与最小所需输入；只阻塞依赖该权限的步骤，其余继续。

测试身份下的验收默认只动该账号自己拥有的测试空间与测试页面，用后清理并读回；不购买、不升级套餐、不绕过产品权益限制。权益限制属于边界，不是询问用户的理由：受限环节如实标未验，换该账号下满足条件的资源（例如有对应权益的空间）继续；没有合适资源则记录未验范围。

出处：用户 2026-10-21 要求。

### 范围扩张需要用户圈定，不算「请示」

全权委托覆盖的是「把已经定好范围的任务执行到底」，不覆盖「范围本身要不要扩大到包含某个新对象」。调研/筛选判定某个候选「技术上站得住」，只说明它没有硬伤、值得摆上桌，不代表它已经进了这一轮要执行的范围——这是两个独立的判断，不能把前者当成后者的默认结果。

| 规则 | 为什么 | 反面教材 |
|---|---|---|
| 调研/筛选得出的候选清单，只代表「技术上没问题、值得摆上桌」，不等于「这一轮该执行」；凡是会产生不可逆公开可见后果的批量对外投递/发布类任务，候选清单出来后先完整摆给用户一遍，等用户明确圈定这一轮实际要执行的子集，再进入执行阶段——这一步是在确认范围边界，不是「问要不要继续」，不违反全权委托 | 技术判定覆盖的是存活状态、内容完整度、是否占位这类客观维度，覆盖不到用户自己的曝光意愿与节奏考量，这类决定只有用户能给；全权委托授权的是「执行」，不是替用户做「范围」决策 | 候选清单判定完「技术上可以对外提交」，不等用户圈定子集就直接把候选逐个排进执行队列 |

### 人机验证：自动化到最后一步，只把那一下点击留给用户

| 规则 | 为什么 | 反面教材 |
|---|---|---|
| 遇到 CAPTCHA / 短信验证码等无法自动化的节点，**前面所有能自动完成的步骤全部做完**（表单填好、页面打开好） | 用户不该重复做机器能做的事；一个 CAPTCHA 不是放弃整条流程的理由 | 把 Naver 注册整套 SOP 甩给用户 |
| **必须用用户的浏览器打开到那个页面**（`opencli`，不是 Claude in Chrome 一类内置浏览器工具——理由见五「这个『用户的浏览器』必须由 opencli 驱动」），不是给一个 URL | 用户看到的应该是已填好的表单，只差点一下 | 「请前往某某网址，输入某某，然后点击某某」 |
| 做完之后**明确说现在浏览器里哪个标签页、要点什么** | 用户切到浏览器应一眼知道该干什么 | 「已打开页面，请完成验证」 |

适用于所有平台：Cloudflare Turnstile、Google reCAPTCHA、任何短信验证码、任何需要人眼识别的步骤。
目标是把用户的操作量从「一整套 SOP」降到「一次点击」。

### 收尾不留尾巴

做完之后的产出是**一段简报**，不是待办清单：做了什么（每项一行）、验证结果（通过/失败）、
确实无法自动完成的事项（写清为什么不能自动做，**以及你已经自动化到了哪一步**）。
「还有 X 没做，要不要做？」这种结尾**禁止出现**。

简报样例：**结果**：本次文档修订已落盘。**证据**：结构与断链检查通过，详情见报告。**阻塞**：无。行为效果未验证，后续评测另按任务范围执行。报告长度按任务复杂度与用户上限校准，必要来源保留。

---
## 二、红线：先查脚本清单，禁止重造轮子

**凡是清单里已有的能力，一律调用现成脚本；不准在对话里现写一段等价实现，也不准手工点一遍界面。**
现写的实现每次形状都不一样，结果不可比、踩过的坑要重踩、上下文白烧，下次换个报表还得再写一遍。
**脚本坏了就修脚本**（改完更新头部的已验证日期），不要绕过它。

判定顺序，从上往下，命中即停：

1. 本 Skill 与兄弟 Skill 的脚本（底账在 [`capability-map.md`](capability-map.md)）；
2. 跨项目资产登记表 `registry.md`（别的项目已写好的，直接去那个路径取）；
3. 当前项目的 `<project>/.rankup/scripts/`；
4. 都没有 → 才新写，写完立刻按主文件「可复用操作必须落成脚本」固化并登记。

### 取数的强制优先级（禁止跳级）

公开 SERP 的顺序只按 [SERP 取数路线](seo-serp.md#serp-取数路线)，不套用以下阶梯。

1. **现有脚本**（`node scripts/xxx.mjs`）；
2. **HTTP/REST API**（`fetch` / `curl`）→ 用完固化成脚本；
3. **用户浏览器 + 现有自动化脚本**（底层走 OpenCLI）→ 没有 API 且需要登录态时；
4. **用户浏览器 + 手动 OpenCLI** → 一次性探路或脚本不覆盖时。

每一级向下的**唯一理由**是「上一级确实不存在」，不是「我对下一级更熟」。
沙箱浏览器不作为本机选项——它没有登录态，用它查需要登录的面板必然拿到错误数据。

**Cloudflare 特别提示**：Wrangler CLI 认 `CLOUDFLARE_EMAIL` + `CLOUDFLARE_API_KEY`（Global Key）
或 `CLOUDFLARE_API_TOKEN`（scoped token）环境变量，**配好后不需要 `wrangler login`**。
段 5 密集操作 CF（DNS、Email Routing、zone 设置），先把环境变量配好（Skill `.env` 或 shell 环境变量，见本文十一），
后面 wrangler 命令和 `curl` API 调用都直接用。Dashboard 上某些开关偶尔点击无响应
（实测 Email Routing 启用开关），此时 API 能立刻生效——遇到 Dashboard 不动别反复点，
直接走 API。【实测 2026-09-03】

**这个阶梯管「取数」，不替代「亲眼看」。** 任何调研在动用任何一级之前，先去 Google、Bing 与目标市场的
本地引擎把词搜一遍，记第一页的页面类型——数据平台给的是模型外推，首页是搜索引擎此刻真正端给用户的东西。
公开 SERP 的通道见 [SERP 取数路线](seo-serp.md#serp-取数路线)，并显式指定地区与语言。

### 抓后台数据的顺序（曾经写反过）

「抓一下后台数据」「导出这个报表」「这站没有 API」——**先查 [`provider-capabilities.md`](provider-capabilities.md)
有没有现成脚本，有就直接跑（`backlink/scripts/*`）；没有才加载 `backlink` 读它的 `harvest.md`**
（虚拟滚动、节流、静默丢行的陷阱全在那）。旧版主文件有两处写成「一律先加载 backlink」，
与取数优先级第 1 级冲突，已统一为「脚本优先」。

### 调研的验收单不是入口

`research-checklist.md` 是**跑完之后的验收单**，不是执行顺序，也不是入口。入口是
[`playbooks/research.md`](playbooks/research.md)。旧版主文件的两张路由表一处说「验收单」、一处说「入口，逐项走完」，
拿验收单当流水线跑会把 9 节清单串行走一遍而不是按 playbook 并行派活。

---
## 三、配额前置检查：花配额之前的第一个动作

**凡是有配额的数据源，开工的第一个动作是问自己在哪一档，不是查第一个词。**

真实事故（2026-08-22）：整场关键词调研按「匿名 10 次/日」规划，省着用，少测 4 个词，报告写成
「配额耗尽，无法验证」——账号其实是 VIP 500/日，当天只用了 66 次。没人问过档位，文档里的默认值被当成了事实。

| 数据源 | 档位怎么看 | 为什么这么定 |
|---|---|---|
| 哥飞工具箱 | 按[官方 Skill 入口](seo-webcafe.md)读取实时工具目录、价格、余额与用量 | 开放接口积分与网站赠送配额分开，以当前实际读数规划，不把旧默认档位当事实 |
| Similarweb / Semrush | 档位与到期日在面板启动时打印一次；**会话复用会跳过启动，读数不再刷新** | 两站已收敛到固定会话名（`semrush-nav` / `similarweb-nav`），复用是常态，所以开工那一次读数往往是全程唯一的一次，整场调研的规模要在开工时定死 |

---
## 四、脚本没有登录态而用户浏览器有：把请求发进浏览器，不要抠 cookie

httpOnly 会话**故意**不让 JS 读到，OpenCLI 也没有导出 cookie 的命令。正确解法不是取出凭据，
而是**把调用挪到已登录的页面里执行**——浏览器自动带会话，凭据全程不离开浏览器，不写 `.env`、不进日志、不进 git。

```bash
S="data-read"          # Bash tool 里用描述性常量，不要用 $$（每次调用 PID 都变）
opencli browser "$S" open "<需登录的数据页>"
opencli browser "$S" eval '(async()=>{ /* fetch(..., {credentials:"include"}) */ })()'
```

浏览器调用写法按 `opencli` Skill；哥飞调用入口见 [`seo-webcafe.md`](seo-webcafe.md)。**eval 体一律包 IIFE**——本环境 eval 上下文跨调用持续，
重复声明会抛错且那次调用根本没执行。

**哥飞工具取数**：加载[官方 `gefei` Skill](seo-webcafe.md)及对应专用 Skill，鉴权、工具与配额口径依官方当前说明执行；官方已覆盖的用途不要回退旧网络端点；官方无等价能力且仍保留的独有用途与社区原文入口见 `seo-webcafe.md` / `webcafe-forum.md`。本地 `money` / `kgr` / `string` / `email` 计算仍可复用，不代表旧网络路径恢复。

---
## 五、浏览器与取数：规则在 `opencli` Skill，这里只留判据

浏览器窗口默认只落副屏/虚拟屏并自动铺开（无副屏才回主屏），规则见 [opencli Skill](../../opencli/SKILL.md#专用窗口与可见性)；不要因窗口池满就提前排队等槽位，实际收到 `dedicated-pool-exhausted` 后再等，也不要改用 Playwright 类沙箱浏览器。

**浏览器动作默认用 OpenCLI 驱动用户本机的 Chrome（dedicated 窗口）；沙箱浏览器（Playwright / agent-browser / headless）仍禁止。**
唯一例外：Claude 桌面 app 内置浏览器（`mcp__Claude_Browser__*`）仅供 Claude 主线程只读查看公开页面（SERP、竞品首页、自己的站）；Codex 与脚本仍一律 opencli，涉及登录态 / 配额的站（Semrush、Similarweb、GSC、ChatGPT 探针等）也仍只用 opencli，SERP 顺序见 [取数路线](seo-serp.md#serp-取数路线)。
沙箱没有用户的 cookie：要登录的目标要么跳登录页，要么以匿名身份返回**看起来正常但内容不同**的结果
（配额更低、字段更少、国家库不同）。这种失败会伪装成「这个工具没有这项数据」，真相是「你没登录」。

公开搜索须显式指定地区与语言；登录态页面直接使用用户的浏览器。

**需要登录态 / 配额的「用户的浏览器」必须由 `opencli` 驱动，不是随便一个能操作到用户已登录浏览器的工具都算数。**
即便是 Claude 自带的浏览器自动化工具（如 Claude in Chrome / `claude-in-chrome`），技术上同样能
操作用户已登录的真实浏览器、同样能通过上面「无痕窗口是不是同一个东西」的判据，但它**不能替代**
`opencli`。差别不在好不好用，在**操作完之后剩下什么**：`opencli` 有 adapter 的编写与自修复能力
（见下表 `adapters.md`）和会话/租约管理，这次摸索一个目标的页面结构、点击路径、字段名踩的坑，
收工时能沉淀成一个可复用的 adapter 或脚本，登记进 `registry.md`，下次同类目标、同类操作直接调用，
不用重新摸索；用 `opencli` 之外的工具操作，不管这次操作本身做没做对，做完**都不产出任何可复用的
东西**——下一次遇到同类目标或同类操作，还是从零摸索一遍页面结构、重新踩一遍同样的坑，等于白做。
**这条对调研阶段与执行阶段同样成立，不因为「只是看一眼」「还没正式提交」而降级**：判断一个需要
登录态的目标能不能做、值不值得做某个操作（有没有对应表单、流程几步、要不要审核）属于调研；真正
去点、去填、去提交属于执行。两者只要落在「需要登录态的页面操作」上，就都必须走 `opencli`——探路
本身就是要沉淀成 adapter 的那一步，换了工具探路，路就白探了。

未安装：`npx skills add example-owner/yan-skills --skill opencli -g -y`。

**除 [SERP 取数路线](seo-serp.md#serp-取数路线)外，反过来同样是硬规则：目标平台有 API 或 CLI、且本机已有凭据能证明（`wrangler whoami`、
`gh auth status` 一类能给出肯定结果的命令），一律走 API/CLI，禁止开浏览器去后台点。**
只有两种情况例外，且只做那一步就退回 API：API 确实不覆盖某个操作；或需要一次性 OAuth /
App 安装授权（只能由用户本人在浏览器里点一次，例如给某个 GitHub org 装 Cloudflare 的
Workers & Pages GitHub App）。反面例子：给站点接 Cloudflare Workers Builds Git 集成，
早期做法是让 agent 去控制台点「连接仓库」「新建 token」「建 trigger」，改成全程用
Cloudflare API（服务查询 → 仓库连接 → 建窄权限 build token → 建 trigger → 写构建环境
变量）之后，同样的接入不再需要打开浏览器，唯一仍需人工点一次的只有 GitHub App 装到 org
这一步。判断「该不该开浏览器」先自问一句：这件事有没有对应的 API 端点或官方 CLI 子命令，
本机的凭据够不够权限——够，就不是「登录态」问题，是「懒得查 API 文档」问题。

| 你要做什么 | 读 `opencli` Skill 的 |
|---|---|
| 会话命名、标签页归属、「我的页面被抢了」 | `references/session-laws.md` |
| 点击/填表/等待/读取/截图 | `references/browser-driving.md` |
| 取数与导出物落盘 SOP（本地接收端、等齐、归并、manifest） | `references/data-extraction.md` |
| adapter 编写与自修复 | `references/adapters.md` |
| `doctor` 红、桥接坏了 | `references/troubleshooting.md` |

### 四条最常被违反的

1. **一个会话一个标签页，N 个页面就要 N 个会话名。** 同名会话共用同一个标签页，「标签页被别人抢了」只有这一个成因，且全程零报错。
2. **不要硬编码通用会话名，也不要在 Bash tool 里用 `$$`。** `$$` 在 Claude Code 的 Bash tool 里每次调用都变——`open` 和 `eval` 的会话名对不上，`eval` 对着空白页执行。实测 2026-08-28：一个探针产生 14 个会话、14 个标签页。用描述性字面常量，或把 `S=$(uuidgen | cut -c1-8)` 存进文件再读回。
3. **不要加 `--window foreground`。** 后台是默认值：开在用户当前窗口里，不抬窗口、不切走他正在看的标签页，也不是无头模式。前台会把用户的活动标签页切走，只有需要他亲自过验证码时才用。要完全挪出用户窗口用 `--window isolated`。（需 OpenCLI 扩展 ≥ 1.0.32，`opencli doctor` 那行就是判据。）
4. **用完 `opencli browser <session> close`；sub agent 退出前必须显式关。** 崩溃不会自动清理，残留会话在用户 Chrome 里看起来就是别人正在做的活儿。
5. **社区采集（Reddit / X / 小红书）动用户浏览器之前先取得本轮同意；采集失败禁止循环回首页重来。** `agent-reach` 对这三个平台的 `active_backend` 就是 OpenCLI，「用 agent-reach」与「借用户的 Chrome」是同一件事，派 sub agent 时要把这一点说破。2026-09-03 实盘：一个采集脚本搜索步失败后反复导航回 reddit.com 首页，用户看到自己的标签页在刷新，两次叫停并要求全程不碰浏览器。零登录态替代路径：HN 与三引擎下拉是纯 HTTP；Reddit 公开内容走 Jina Reader 读 `old.reddit.com` 搜索页或 redlib 镜像（直读 reddit.com 会 403）；B 站 `bili-cli`、YouTube `yt-dlp`、V2EX 公开 API、GitHub `gh` 都不碰浏览器。用户明确不许碰浏览器时，报告里写「X 平台按用户指示跳过」，不许换个脚本再试。

### 抓到的数据不许留在下载目录

首选**本地接收端**（页面 `fetch` POST 到只监听本机回环地址的服务，直接写进项目目录），退路才是下载目录 + 落盘脚本。
**接收端的端口不能写死**，理由与会话名不能写死同构：端口被另一个任务占用时，常见的后台常驻写法会静默失败，
而页面的 `fetch` 照样返回 200——**打到的是另一个项目的接收端**。落盘脚本属于项目侧，固化进 `<project>/.rankup/scripts/` 并登记到 `INDEX.md`。

---
## 六、数据面板（Semrush / Similarweb）：先查能力表，再决定开不开浏览器

「这个面板能不能拿到 X」的答案已经写在 [`provider-capabilities.md`](provider-capabilities.md)——
用真实登录态点出来的测绘表。**先查表，不要现开浏览器翻一遍。** 脚本缺口与优先级在 [`provider-script-gaps.md`](provider-script-gaps.md)。

四条最省事的结论：

1. **两家的 API 和 MCP 全是死路，别再试。** 共享账号代理出借的是会话不是账号；API key 和 OAuth 同意页住在账号设置区。浏览器抓取不是临时替代方案，它是这个账号形态下唯一正确的方案。
2. Semrush 有 49 个页面是「做」层（写文章、发帖、建项目），本项目一个都不用；规划取数覆盖率时不要把它们算进分母。
3. **页面卡在「一直加载」时主动刷新重试**（刷 2–3 次才判 `unavailable`）。绝对不要把「卡加载」写成「功能不存在」或「零流量」——静默错数是这里最贵的错误。
4. 上一版审计报的 4 个「功能缺失」有 3 个是误报。判「缺失」前必须走三步：搜界面名 → 试旧路径看跳转 → 查更新日志。

### 会话名：配额站不传 `--session`

Semrush / Similarweb 的脚本**收敛到固定会话名**（`semrush-nav` / `similarweb-nav`），**不要传 `--session`，
也不要每个 agent 一个会话名**。它们是配额站：会话名就是并发度，固定名让 daemon 把并发排成一队；
传了会被忽略并打一行 stderr。Ahrefs 同理，固定 `ahrefs-nav`。旧版主文件的 Rankup CLI 示例带着 `--session`，已改正：

```bash
npx @example-owner/rankup catalog semrush --modules      # 展开工具箱 → 功能页树
npx @example-owner/rankup catalog --gaps                 # 只看两家没摸到的地方
npx @example-owner/rankup capture semrush keyword-overview --keyword "<词>" --db us --out-dir .rankup/provider-audit/keyword-us
npx @example-owner/rankup audit similarweb --manifest .rankup/provider-audit/similarweb.json --out-dir .rankup/provider-audit/live/similarweb --resume
```

- 同一平台首页最多用于首次启动一次；进入工具域名后走内页，不要每项报告重新经过首页。
- `audit` 的 manifest 既是页面目录也是续跑入口；每页证据固定八件（page.txt / page.html / DOM / AX / parsed / app JSON / network shape / 全页截图）外加带 SHA-256 的 `receipt.json`。截图不做遮罩；只有 Cookie、登录令牌这类可直接接管账号的凭据不落盘。
- 国家数据库不能只看默认美国：先看 global/country distribution，主要需求在别国时切到该国家库复核；抓取失败或权限不足不能写成零需求。
- 更通用的一条：**脚本的国家/地区/语言参数默认值不代表全球**。能选全球的平台（Google Trends 的 `geo` 留空、Similarweb 关键词生成器的 `country=999` Worldwide）默认就该给全球；不能选全球的平台（Google 网页搜索、App Store、Google Play、Chrome Web Store、广告透明度中心……）本来就要按国家/语言查，这层默认无法消除，但脚本的产出记录必须把这次用的国家/语言写清楚，不能只留在请求 URL 里，事后要能从产出文件本身查出当时的口径。文档示例命令里出现的 `us`/`en` 只是占位，不代表"默认就该这样"或"标准做法"——换目标市场前自己想清楚要传什么。

### 两家「流量」口径不同，对不上要查清原因

对齐三样东西——**地理范围 / 面板页面 / 口径定义**——方法在 [`experiences/webcafe-experiences.md`](experiences/webcafe-experiences.md)
「对齐口径要对齐三样东西」与「两个数分别是什么」两节（含 `byCountry` 只有 Top-N 不能求和）。
本 Skill 自己的实测判据：**Semrush 的自然流量在单个大头词以第 5–10 位撑起过半模型流量时会高估 4–13 倍**，
拿到域名自然流量后先拉排名词分布再决定信不信总数（[`demand-sources/validation-chain.md`](demand-sources/validation-chain.md#②六四-semrush-的自然流量什么时候不能信先看它的词库分布再决定信不信总数) [②·六·四](demand-sources/validation-chain.md#②六四-semrush-的自然流量什么时候不能信先看它的词库分布再决定信不信总数)）。
三样都对齐了还差几倍才是真矛盾；对不上先怀疑口径，不要先怀疑数据源坏了。

---
## 七、兄弟 Skill：本机装着几十个，能用的只有一小半

取舍写在 [`skill-ecosystem.md`](skill-ecosystem.md)。**加载 Skill 有上下文成本，不是越多越好**，接入的唯一理由是
「rankup 现在做不到或做得差」。找不到能力的顺序：[`capability-map.md`](capability-map.md) → `skill-ecosystem.md` → 最后才按 [`integrations.md`](integrations.md) 用 find-skills。

**已点名的兄弟 Skill 本机没装 → 用 `find-skills` 装上再继续，不跳过、不现写替代。** 每台机器装的
Skill 集合不一样，文档只保证「该用什么」；遇缺就跳过会让流水线静默少一条腿（社区验证、去 AI 味、生图），
现写替代又回到重造轮子。处置细则见 `skill-ecosystem.md`「缺 Skill 的处置」。

两条会当场出事的边界：

| 陷阱 | 判据 |
|---|---|
| 全局有个 Skill 叫 `seo-audit`，rankup 自己有个脚本叫 `seo-audit.mjs`——同名，方向相反 | **不要加载那个 Skill。** 它开场先问六个问题，与「全权委托」正面冲突；体检就跑 `scripts/seo-audit.mjs`，判读用 `seo-box.md` |
| `/write` 是中文写作的唯一入口 | **用 `/write`，它自带起稿、改稿与去 AI 味体检，不依赖别的 Skill**；分工见 `skill-ecosystem.md`「`/write`」 |

`ai-seo` 与 `seo-geo` 只取参考文档，不跑 `seo-geo/scripts/*.py`（走付费凭据，且与 rankup 取数口径重复）。
`keyword-research` 自己不带数据源，由 rankup 先取数，它只做意图分类与聚簇，**严禁跑它的 Score 相**（两个输入都是模型自己编的）。

---
## 八、已证实的高频错误（禁止再犯）

| 错误做法 | 正确做法 | 为什么是错的 |
|---|---|---|
| 为拿哥飞论坛内容去问 `ask`（哥飞.ai） | 先 `webcafe-forum.mjs chat-search` / `search` 拿原文，保留本地入口 | 2026-09-30 实时目录与试用确认：官方 chat 检索只有哥飞发言节选，knowledge_read 非全文且群聊去昵称；原文、论坛全集与悬赏投票榜无等价工具。本地悬赏榜和群聊搜索本轮实跑成功，官方知识库另扣积分 |
| 以为哥飞工具箱只有少量接口 | 加载[官方 `gefei` Skill](seo-webcafe.md)，读取实时工具目录 | 工具能力与价格以供应商当前说明为准 |
| 为算 KGR/TDK 去开网页或消耗配额 | 本地命令 `kgr` / `string` / `money` / `email` | 纯本地、零配额、支持 `--batch` |
| 拿 `new.web.cafe` 的 HTTP 200 当「取到了」 | 看 `access` 字段 / 正文空不空 | 该站匿名不返回 401，只把正文抹成空串 |
| 对 `kind:collect` 的悬赏只读 `answers[]` | 读 `collect.board[]` | 征集型内容不在 answers 里，会对着几百条榜单报「0 条」且不报错 |
| 用站内哥飞 AI 代做调研或审站 | 直接用 官方 `gefei` Skill 调开放接口，Rankup 自己判读；`tools` / `me` 先查价格和余额 | 实时工具目录覆盖选词、流量、SERP、页面等数据；旧聊天路径不再是默认流程 |
| 用 Claude in Chrome / 手动 OpenCLI 操作 Similarweb、Semrush 面板 | `similarweb-query.mjs` / `semrush-overview.mjs` 等 | 脚本已存在，手操浪费上下文且不可复现 |
| OpenCLI 会话名用通用常量如 `work` | JS 用 `defaultSession('base')`；shell 用描述性常量 | 多任务撞名 → 拿到别人的页面，零报错 |
| 用沙箱浏览器访问页面 | `opencli browser <描述性会话名>` 驱动用户的 Chrome | 沙箱没有 cookie，登录面板会返回匿名态数据 |
| 手工去 GSC / Bing 后台点「提交站点地图」 | `webmaster-sitemap.mjs <gsc\|bing\|yandex> submit` | 两个后台各有坑，手操每次重踩 |
| 项目里维护「要推给 IndexNow 的 URL 数组」 | `indexnow-submit.mjs` 默认从线上 sitemap 取 | 硬编码数组必然漂移，方向永远是「新页面没推」 |
| 把 IndexNow 推送写成「文档里的一条命令」交给人记 | 焊进项目自己的 `ship` 命令（第九节） | 漏推不会让任何东西变红 |
| 用 Claude in Chrome 逐个点 GSC 移除工具 | `gsc-remove-urls.mjs` | 6 个 URL 要点 30+ 次且按钮位置漂移 |
| Cloudflare Web Analytics 手嵌 beacon 时把 `site_tag` 填进 `token` | `token` 必须是 `site_token`；接完用 GraphQL `rumPageloadEventsAdaptiveGroups(filter:{siteTag})` 查 `count > 0` | 两者同形（32 位 hex），填错不报错、脚本照样 200，只是永远 0 数据——一个站这样空跑了 45 天 |
| Lighthouse 单跑当性能基线 | `pagespeed.mjs collect --strategy both` 直接落 LHR JSON | 单跑只有实验室一半；现场那块不存在 = CrUX 流量不足，不是 0、不等于通过 |
| 页面有占位链接 / 占位文案 / 占位图片就上线 | 上线前全站扫一遍，占位一律清掉或整块删掉 | Google 会把它判成垃圾站，是段 3 的红线 |
| 文案里手打由构建脚本生成的数字（兼容条数、目录规模、扫描总数） | 组件从生成的 JSON 注入，文案留槽位 | 实测同一个站同时挂着三套数字：每次重建目录数字就漂，而文案不会跟着变 |
| 并行 sub agent 在共享 scratchpad 里用 `dump.json` / `edit.py` 这类无前缀文件名 | 文件名带自己的页面 slug 前缀 | 实测一个 agent 的中间产物被兄弟 agent 覆盖，脚本读到别人的数据且不报错 |
| `spawn(..., { detached: true })` 只靠 `try/finally` 清理 | 额外注册 `process.on('exit'/'SIGINT'/'SIGTERM')` 兜底 kill | 父进程被外部强杀（工具调用超时、会话中断、手动 kill）时 `finally` 不会执行，`detached`+`unref()` 的子进程会被系统收养成永久孤儿进程；`pagespeed.mjs` 的 `startForegroundKeeper` 曾因此留下一个每 15 秒抢一次前台焦点的常驻进程（2026-09-12）。后续复核发现这个具体案例其实不需要 detached 子进程——它是从一个本来就在跑的同步轮询循环里调用的，直接在循环里顺手 activate 即可，`pagespeed.mjs` 已在同一天改掉，不再有这套机制；本条规则本身仍适用于其他确实需要 detached 进程（父进程退出后仍要继续跑）的场景 |
| sub agent 撞 API 会话限额（429）死掉后从头重做 | 先看它已落盘的文件，限额重置后只补没做完的那半截 | 起稿类 agent 边写边落盘，死在改稿中途时文件往往已经改了一大半；重派前跑一次检查脚本定位剩余项 |
| 关键词短语命中一个 KD 极低的词就当机会 | 先亲眼看 SERP 页面类型再判 | 实测一个「计算器」类短语 KD 0，首页全是舞台灯光计算器；一个换算类词根的下拉被地名与机器名淹没；同名歧义是低 KD 最常见的假信号 |
| 在生产环境自测支付验证付款链路 | STG/沙箱无限测；积分验证用 D1 SQL 直接发放；PROD 付款等真实用户 | 自己给自己付款被支付商（Anyway/Stripe/PayPal）判定为欺诈性交易，触发风控甚至拉黑商户账号（2026-10-26 用户明确禁止） |

---

## 九、静默收尾动作：焊进命令，不要交给人记

**判据一句话：「漏掉这一步，会有什么东西变红吗？」答案是「不会」，那它就不该由人来记。**

改完代码准备出荷时，凡是「主要工作做完之后还必须做、但漏了不会有任何报错」的动作
（推送索引、清 CDN 缓存、打版本标签、发 webhook、重新抓 OG 图），**必须在同一个任务里焊进出荷命令**，
不允许以「记得跑一下 xxx」的形式交付。危险不在难，在**失败是静默的**：构建绿、测试绿、页面 200，没有任何信号提示你漏了。

正确形态三条（脚本进项目仓库 / 配置单一事实源 + 断言挂 `test` / 焊进 ship 后段）写在
[`search-platforms.md`](search-platforms.md)「挂进发布流程」——那边是权威，动手前去读那一节。
出荷前自查：**这次改动新增或修改了线上可访问的 URL 吗？** 是 → 出荷命令里必须含索引推送。

---

## 十、接入看板与线上实测口径

`.rankup/integrations.md` 是项目所有平台接入的**唯一看板**——做了什么、没做什么、为什么不做，一张表说清。

| 规则 | 为什么 | 反面教材 |
|---|---|---|
| 完成一项接入，**立刻**打 ✅ 并写证据和验证日期 | 不记等于没做，下次 review 会重来一遍 | 接完 Clarity 没记，review 判「未接入」又走一遍 |
| `rankup review` 必须**线上实测**逐项验证，不采信勾 | 代码改了、键换了、部署覆盖了——✅ 不代表线上还活着 | 清单写 GA4 ✅，线上 script 被删了三个月没人发现 |
| `rankup init` 用完整清单初始化全部 ⬜ | 一开始就知道要做多少事，不靠记忆 | 忘了接 IndexNow，上线两个月没被 Bing 收录 |
| 「不接」标 ❌ 并写裁决依据 | 区分「还没做」和「决定不做」 | AdSense 标 ⬜，每次 review 都催，其实早决定不挂广告 |

已上线站点至少覆盖以下平台（`rankup review` 逐项验证；接入步骤见 [`search-platforms.md`](search-platforms.md) 与 [`analytics-platforms.md`](analytics-platforms.md)）。前三行是批 A（域名无关，预览域即可接）；其余搜索/索引/外链/邮箱/受众忠诚度行是批 B（域名定稿后一次接完，顺序与粒度对齐 [`lifecycle/stage-5-launch.md`](lifecycle/stage-5-launch.md) 段 5「批 B 平台清单」与 [`checklists.md`](checklists.md) 段 5「批 B 清单逐行有状态」）：

| 类别 | 平台 | 验证方式 |
|---|---|---|
| 托管方分析 | Cloudflare Web Analytics | `curl` 线上 HTML grep `cloudflareinsights` **只证明脚本在**；必须再用 GraphQL 查 `count > 0`（第八节那条事故） |
| 产品分析 | GA4 | grep `gtag` 或 `googletagmanager` |
| 行为分析 | Microsoft Clarity | grep `clarity.ms` |
| 索引推送 | IndexNow | `curl` 线上密钥文件 HTTP 200 |
| 搜索平台 | Google Search Console（GSC） | 后台查验证 + sitemap 状态 |
| 搜索平台 | Bing Webmaster | 后台查验证 + sitemap 状态 |
| 搜索平台 | Yandex Webmaster | grep `yandex-verification`；爬虫 UA `YandexBot` |
| 搜索平台 | Naver Search Advisor | grep `naver-site-verification`；爬虫 UA `Yeti` |
| 外链视角 | Ahrefs Webmaster Tools（Ahrefs WA） | 后台查项目验证状态；grep `analytics.ahrefs.com` |
| 站点体检 | Ahrefs Site Audit | 后台查有已完成的抓取；`ahrefs-site-audit.mjs report <id> <section>` |
| 邮箱 | Cloudflare Email Routing `hello@` + SPF / DKIM / DMARC | 收信与防冒充分开验收：按 [`cloudflare-stack.md`](cloudflare-stack.md) §8.6 盘点用途及发信子域、补齐并回读策略；权威/公共 DNS 生效，外发认证通过或有依据标不适用；`p=none` 仅观察，不能以收信成功代替防护完成 |
| 受众忠诚度 | Preferred Sources 引导按钮 | 人工核对页面已有引导按钮/组件 |
| 品牌资产 | favicon / manifest / icons | `curl` 各路径 HTTP 200 |
| SEO 元素 | title / description / robots / OG（含图） | grep 各标签，逐页 |
| 结构化数据 | JSON-LD | grep `application/ld+json` |
| AI 就绪度 | is-agentic | `is-agentic.mjs scan` |
| 多语言 | hreflang / `<html lang>` | 仅多语言站点 |
| 兜底 | 其他能带流量的平台 | 目标市场有本地引擎或本地站长工具就加一行，一个不漏 |

**批 A/批 B 每个平台一行独立勾选，抄录时不得合并或省略；状态只能是 ✅（附证据）/❌（写裁决依据）/⏸（写卡点）/⬜，表头不得用『⬜=未在本文件核实』这类弱化口径，看板必须与 `checks.md` 同步。**

**`rankup review`/`scripts/review.mjs` 的逐行核对范围（2026-09-13 独立验收澄清）**：`review.mjs` 的 `checkIntegrationRows()` 只逐行核对上表里的**账号/平台接入行**（Cloudflare Web Analytics、GA4、Clarity、IndexNow、GSC、Bing、Yandex、Naver、Ahrefs WA、Ahrefs Site Audit、Email Routing、Preferred Sources、兜底这十三行）——这些都要在第三方后台开账号或拿验证凭据。同一张表里**品牌资产、SEO 元素、结构化数据、AI 就绪度、多语言**这五行是代码级行，靠代码/页面本身满足，不需要账号，`review.mjs` 不逐行核对它们；它们由段 4 上线前闸门（`references/lifecycle/stage-4-prelaunch.md` 段 4 C 节「上线前闸门」0–6 + 4b）覆盖检查。看到 `review.mjs` 没报这五行的缺口，不代表它们免检，去段 4 闸门找判据。

---

## 十一、令牌统一放 Skill 根目录的 `.env`

**由 Rankup 脚本直接读取的第三方令牌只有一份，放在 Skill 根目录的 `.env`，所有项目共用；官方哥飞凭据由其 CLI 自管，不由 Rankup 读取。**
这些令牌属于**工具账号**（关键词难度、SERP、体检这类第三方服务），不属于任何一个站点。放进项目就会出现同一个令牌在 N 个项目里各存一份，
过期时要改 N 处，漏掉的那几处会以「配额用尽」「未授权」的面貌出现，排查方向完全错。

| | 放什么 | 例子 |
|---|---|---|
| Skill 的 `.env` | 跨项目的工具账号令牌**真实值** | `SERPER_API_KEY`、`CLOUDFLARE_API_TOKEN`（若是 Global API Key 还要 `CLOUDFLARE_EMAIL`） |
| 项目的 `secrets.md` | 本项目专属凭据的**名称、用途、保管位置**，绝不写真实值 | 部署密钥、支付密钥 |

1. **必须被 `.gitignore` 排除，且要断言。** `git add -f` 就能绕过 `.gitignore`，所以 `scripts/validate-rankup.mjs` 断言它不被 git 追踪，违反即构建失败。与 `registry.md` 用同一条防线。
2. **读取顺序：环境变量优先，再退到 Skill 的 `.env`。** 便于临时覆盖。
3. **调用方脚本必须和驱动脚本用同一套解析。** 只看环境变量的调用方会在令牌配好的情况下判「没有令牌」，退回匿名档撞配额，而报错在教人去设一个已经设好的变量。
4. **令牌失效时更新这一个文件**，不在项目里另建副本；某处读不到，修读取逻辑。
5. **真实值不出现在任何回复、日志、提交或落盘数据里。** 需要说明时只说键名与所在文件。
6. **Cloudflare 凭据额外认一套 `CF_` 简写别名**，统一解析走
   [`../scripts/lib-cf-auth.mjs`](../scripts/lib-cf-auth.mjs) 的 `resolveCfAuth`（2026-09-13 收敛）：
   API Token 方式认 `CLOUDFLARE_API_TOKEN` 或 `CF_API_TOKEN`（同时设置时 `CLOUDFLARE_API_TOKEN`
   优先）；都没有则退到 Global API Key 方式，email 认 `CLOUDFLARE_EMAIL` 或 `CF_EMAIL`、
   key 认 `CLOUDFLARE_API_KEY` 或 `CF_GLOBAL_KEY`（同样 `CLOUDFLARE_*` 优先），email 与 key
   必须成对出现。`cf-zone-setup.mjs`、`cf-analytics-setup.mjs`、`cf-agent-baseline.mjs`、
   `cf-builds-connect.mjs`、`yandex-setup.mjs` 统一改走这个函数，不再各自手搓判据——
   曾经五份手搓实现各读不同的变量名，本机凭据明明配的是 `CF_EMAIL`+`CF_GLOBAL_KEY`，
   却有脚本读不到，正是规则 3「调用方脚本必须和驱动脚本用同一套解析」要挡的那类问题。
   account id 是同一类问题的另一处：认 `CLOUDFLARE_ACCOUNT_ID` 或 `CF_ACCOUNT_ID`
   （同时设置时 `CLOUDFLARE_ACCOUNT_ID` 优先），统一解析走同一个文件的
   `resolveCfAccountId`；两个都没配时它会调 `GET /accounts` 兜底，账号唯一直接用，
   账号为空或有多个则报错列出这两个变量名（不打印任何凭据值）。

安装后 `.env` 不存在是正常状态，首次需要令牌时创建即可。

---

## 十二、完成标准

一次 `rankup` 工作只有同时满足以下条件才算完成：

1. 用户要求的产出已经存在。
2. 相关类型检查、测试、构建或迁移验证通过。
3. 若涉及发布，真实线上目标和关键路径已验证；上传成功或 Worker Ready 不能单独证明完成。若本轮初始化了绿地项目，**远端私有仓库必须存在且当前状态已推送**。
4. **本段 [`checklists.md`](checklists.md) 的 check 全部过闸**，每一项都在 `.rankup/checks.md` 记了证据；做不了的标 ⏸ 并写明原因。
5. 相关 `.rankup/` 文件已更新，过时的交叉引用已一并修正。
6. 说明完成内容、验证证据、仍存在的风险和需要用户处理的外部事项。
7. 本次必需子任务已交付并消化；一般阻塞只挡依赖部分，其他获授权工作继续推进；外部模型失败仍按上文停止规则执行。

---

## 十三、`rankup check` 与 `rankup review` 的边界

`check` 是高频命令，**必须保持轻量：全程零配额、不派七组 agent**。它判「第一个没过闸的环节还差什么」，然后直接做。
但它要判一次要不要升级（判据在 [`playbooks/site-review.md`](playbooks/site-review.md) 第二节第 4 小节：已上线但 `audit.md` 缺失或过小、
`.rankup/` 整个不存在、距上次体检超过一轮且中间动过线上 URL、或用户问的其实是「站有什么问题」）。
**命中任一条时，先明确说一句「这已经不是 check，是 review」，再转全站体检流水线**，不要回来问用户要不要跑，
也不要在 check 的名义下偷偷派七组 agent——旧版主文件一句说「零配额不派 agent」、下一句说「直接转体检」，边界就是这一句话。

`rankup doctor` 是第三个命令：只整理 `.rankup/` 与根层登记，不碰站点代码与线上；三者分工表见 [`maintenance.md`「六」](maintenance.md#六rankup-doctor整理-rankup-的显式入口)。

---

## 十四、占位红线（段 3 / 段 4 / 段 5）

**任何页面不得出现占位链接、占位文案、占位图片、占位联系方式、占位法律页。** Google 会把这种页面判成垃圾站，
一旦判定，后面的 SEO 全白做。宁可整块删掉，也不留一个占位——**处置原则是「宁可整块删掉，不留占位」**，
不允许「先留着，后面再补」。

**这条红线开发期一直有，实际漏法是上线时没人复核。** 段 3 开发时禁令写在这里，但闸门清单和上线前 review
过去没有把「占位专项复查」列成独立必过项，于是出现「开发时知道不许有占位、上线前没人对着清单专门查一遍」的
执行缺口——多个站上线后仍被发现有占位超链接、占位文案。因此本条同时是段 3（开发期自查）、段 4（上线前 review，
逐 URL 复查）、段 5（放开索引前重跑）三处闸门的判据来源，任何一处「过不了」都不许放行到下一段。

### 占位的五个类型

1. **占位链接**：`href="#"`、`href="javascript:void(0)"`（或任何 `javascript:void` 变体）、指向 `example.com` /
   `example.org` / `example.net` 的链接、指向站内不存在页面（404）的 `href`、锚文本或链接目标违反[二十一](#二十一禁止建设中内容与功能区域)的空壳、社交图标 `href="#"`（图标位摆在那但没有真实主页）。
2. **占位文案**：lorem ipsum、`FIXME` 标记（建设中类文案统一见[二十一](#二十一禁止建设中内容与功能区域)）、"Your text here"、单独出现的 "Lorem"、
   方括号模板变量（如 `[Company]`、`[Product Name]`、`[Your Name]`、`[Address]`）、违反[二十一](#二十一禁止建设中内容与功能区域)的空壳文案、未替换的模板变量（如 `{{title}}`、`{{company_name}}`）。
3. **占位图片**：`placehold.co`、`via.placeholder.com`、`picsum.photos`、`dummyimage.com` 这类占位图床、
   文件名含 `placeholder` 的图片（如 `placeholder.png`）、空 `src`（`src=""`）、缺图导致 broker/图标位显示
   浏览器默认破图标。
4. **占位联系方式**：`your@email.com` 这类模板邮箱、`+1 234 567` / `+1 234 567 8900` 这类模板电话号码。
5. **占位法律页**：隐私政策 / 服务条款里残留脚手架或模板自带的公司名、地址、示例条款，没有替换成本项目真实信息。

### 检测方法：grep 正则（线上 HTML 与源码都能用）

```bash
# 占位链接
grep -noE 'href\s*=\s*"#"|href\s*=\s*"javascript:void\(0?\)?"|href\s*=\s*"[^"]*example\.(com|org|net)[^"]*"' <file-or-html>

# 占位文案
grep -noiE 'lorem ipsum|\bFIXME\b|your text here' <file-or-html>
# 建设中类文案用二十一的渲染产物检查器，不对裸源码套词表
grep -noE '\[(Company|Company Name|Product|Product Name|Your Name|Address)\]|\{\{\s*[a-zA-Z_.]+\s*\}\}' <file-or-html>

# 占位图片
grep -noiE 'placehold\.co|via\.placeholder\.com|picsum\.photos|dummyimage\.com' <file-or-html>
grep -noE 'src\s*=\s*"[^"]*placeholder[^"]*\.(png|jpg|jpeg|svg|webp)"|src\s*=\s*""' <file-or-html>

# 占位联系方式
grep -noiE 'your@email\.com|\+1[\s.-]*234[\s.-]*567([\s.-]*8?9?0?0?)?' <file-or-html>
```

对**源码**跑：`grep -rn` 上面每条正则到项目根（排除 `node_modules`、构建产物）。
对**线上 HTML**跑：按 sitemap 逐 URL `curl` 下来再跑同一批正则，不能只抽查首页——「没人想起来改」的
往往正是流量最小、review 时最容易被跳过的那一页。

`scripts/seo-audit.mjs` 已把这批正则内置为每页 issues 里的 `PLACEHOLDER_*` 系列 code（源码见脚本内
`analyzePlaceholders` 函数），跑 `--sitemap` 时自动逐页命中，不需要额外开关；命中即代表这一页有占位，
不看分级、不看阈值，出现即算数。

### 处置原则

**宁可整块删掉，也不留一个占位。** 内容没准备好就不渲染那个区块，不写占位再等以后回填——「先占位再回填」
是这条红线实际被踩过的失败模式：占位一旦上线就没人会再回来补，等到被发现时已经是「上线后仍有占位」的既成事实。

上线前闸门（段 4）与放开索引前复查（段 5）要按 sitemap 全站扫一遍，扫描口径在 [`checklists.md`](checklists.md)。

## 十五、面板与网页操作「对不上」时的回流：先分诊，确认是漂移才改原文档

Semrush / Similarweb / seo.web.cafe（含哥飞 AI）/ 哥飞论坛 / GSC、Bing、Naver 等站长工具，
以及所有走 OpenCLI 驱动浏览器的脚本，文档里写的口径、路径、字段、配额，都是某一天实测出来的。
用的时候发现「和文档说的不一样」，**跑完这一轮必须处理**，处理只有两种结果：
确认是**平台本身变了**（`provider-drift`）→ 修 Skill 原文档；确认是**环境问题**（`environment-issue`）→ 只记项目侧 `journal/`，Skill 一个字不动。

**为什么不能看到一次对不上就改**：同一个现象，浏览器扩展版本旧、标签页在后台没渲染、会话被别的采集器抢了、
网络抖动、Tools Share 节点额度满、当天配额用完、当天面板故障，都会长得和「面板改版」一模一样。
把一次环境故障写成「Semrush 这个报表没了」，下一个人就会绕开一个其实好好的功能——**这比不回流更糟**。

### 分诊阶梯：五层全过才算漂移

| 层 | 排除什么 | 怎么做 | 过不了怎么记 |
|---|---|---|---|
| 1 同命令重跑 | 瞬时抖动 | 原样再跑一次，间隔 ≥ 1 分钟 | 第二次正常 → `environment-issue: transient`，不回流 |
| 2 浏览器与会话 | 扩展旧、标签页后台、会话被抢、登录掉了 | `opencli doctor` 全绿；换会话名重跑；确认标签页可见（`visibilityState`）；面板启动行打印的档位与到期日正常 | 任一不正常 → `environment-issue: browser/session`，修环境不修文档 |
| 3 额度与配额 | 节点额度满、当日配额用完、账号降档 | `tools-share-node.mjs list` 看节点余量；哥飞按[官方 Skill](seo-webcafe.md)查实时余额与用量；Semrush/Similarweb 看启动时打印的额度 | 额度问题 → `environment-issue: quota`，记进 `journal/`，明天再验 |
| 4 人眼对照 | 脚本 selector 坏了 vs 页面真的变了 | 在用户浏览器里**手动打开同一页面**，截图；对照文档描述的位置、字段、按钮。截图落 `.rankup/evidence/drift-<平台>-<date>/` | 页面和文档一致、只是脚本抓不到 → 是**脚本坏了**，按「脚本坏了修脚本」处理，文档不动 |
| 5 跨时段或跨对象复现 | 单日故障、单个输入的特例 | 换一天（或至少隔 6 小时）再跑一次；再换一个域名/词跑一次 | 只在一个时段或一个对象上复现 → 仍记 `environment-issue: unconfirmed`，附证据等下次 |

五层都过、且第 4 层截图证明**页面本身**已与文档不符 → 判 `provider-drift`，才允许改 Skill。

### 确认漂移之后怎么改

1. **修订原条目，不并列**：在 `provider-capabilities.md` / `seo-webcafe.md` / `webcafe-forum.md` / `search-platforms.md` 等原位置改，
   并同步 `data/provider-capabilities.json`（两边不一致 `provider-doc-sync` 会挂）。旧说法删掉或标 `superseded`，不留两个版本让下一个人猜。
2. **改的那一句带三样东西**：新的已验证日期、原来怎么说、现在观察到什么（一句话），证据目录路径留在项目侧 `journal/`，Skill 里只写「已验证 YYYY-MM-DD」。
3. **脚本随文档改**：口径变了脚本头部的已验证日期与字段说明一起改；脚本坏了先修脚本再改文档，顺序不能反。
4. **走晋升门**：`evolution.md` 第 7 节的条件对这类修订同样适用，尤其第 4 条——能写出一条「改之前跑会错、改之后跑对」的核验（哪怕只是一次实跑记录）。
5. 没过五层的，一律留在项目 `journal/` 的「面板对不上」小节，写清排除到了第几层、缺什么证据；`rankup review` 时再看要不要补验。

## 十六、组件库红线（段 3 / 段 4）：UI 只准来自组件库，不许自己造控件

用户最常见的开口方式是「做个功能吧」「做个内页吧」，然后直接进开发。这时第一条约束不是 SEO，是 UI 从哪来：
项目是用 shadcn 的命令行初始化的，`components/ui/` 里已经有一整套组件，**任何功能、任何页面的控件一律从这里取**。

| 规则 | 为什么 | 反面教材 |
|---|---|---|
| 先 `ls components/ui/` 看有没有；有就用，没有就 `pnpm dlx shadcn@latest add <组件>`；shadcn 没有的装同一生态（Radix / React 生态里带可访问性的现成包），装完再用 | 组件库带着键盘导航、焦点管理、暗色模式、ARIA 和统一视觉，手写一个下拉框这些全丢，且每个站各写一遍没人维护 | 用 `<div onClick>` 拼一个下拉菜单；用绝对定位 `<div>` 当弹窗；自己写日期选择器 |
| **禁止手写**：下拉框、弹窗 / Dialog / Sheet、日期选择、表格分页、Toast、Tabs、Tooltip、Command 面板这类基础控件 | 这些正是最容易「看着能用、键盘和读屏全坏」的一类，也是 Lighthouse 可访问性分和 GEO 就绪度掉分的常见来源 | 「组件库那个不好改样式，我自己写一个」——改样式走 className 与 variants，不走重写 |
| 判据：在业务目录 `grep -rn 'role="dialog"\|role="listbox"\|role="combobox"\|<select' apps/`，命中的每一处都要能指出来自 `components/ui/` 哪个文件或哪个已安装的包；指不出来的就是手写，打回 | 让「有没有手写」变成可 grep 的事实，不靠自觉 | 代码评审时说「应该都是组件库的」 |
| 这条与「不重复造轮子」（段 3）是同一条纪律在 UI 层的落地，闸门在 `checklists.md` 段 3「UI 只来自组件库」，步骤 check 在 `references/lifecycle/stage-3-build.md` 3.3 | 一处判据两处指路，不各存一份 | — |

---

## 十七、IndexNow 发布推送

操作与 lastmod 窗口唯一源见 [`search-platforms.md` IndexNow](search-platforms.md#12-indexnow)，验收只看 [`checklists.md` 段 5 的 IndexNow 行](checklists.md)。

---

## 十八、ID / token / 密钥等标识符禁止从截图或记忆中抄录

复制任何平台分配的标识符（Measurement ID、Project ID、Tracking Code、API key、
CNAME 值、TXT 记录值等）时，**必须从页面元素直接获取文本或点击平台的复制按钮**。
禁止从截图 OCR、从上一次对话的记忆、或从人工转录中抄录。

| 规则 | 为什么 | 反面教材 |
|---|---|---|
| 获取 ID 的唯一合法来源：页面 DOM 里的文本节点（`read_page` / `get_page_text` / `javascript_tool` 取值）或平台提供的「复制」按钮（点击后从剪贴板读） | 截图 OCR 会把 `B` 读成 `8`、`N` 读成 `W`；记忆会在会话压缩时丢失精度；人工转录更不可靠——这些错误**在功能层面不报错**，数据静默流进错误的账号 | GA4 Measurement ID 从截图里读，`7BB4N5` 变成 `78B4W5`，代码里埋的是错的 ID，GA4 实时报告永远收不到数据但页面不报错 |
| 拿到 ID 后**立刻写进代码或配置**，不要先存到中间变量、临时文件、或对话里隔几轮再用 | 中间步骤越多，被压缩、被覆盖、被手误的概率越高 | 先「记住」ID，做完其他事回头再用，结果用的是压缩后的残值 |
| 部署后用线上 HTML **反向 grep** 确认 ID 与控制台里的一致 | 唯一的闭环验证；光看代码里有没有不够，要看线上跑的是不是对的那个 | 代码里有 ID、部署成功、但 ID 是错的——三个绿灯全亮，数据全丢 |

---

## 十九、驱动浏览器等待第三方页面渲染：一条判断链，不是一条规则

第三方页面渲染的绕行、遮挡与前台判断、进程生命周期及运行副本排查，见[浏览器渲染等待](discipline/browser-rendering.md)。

## 二十、省 token 工作流

1. **上线/改版验收优先命令化**：优先 `node scripts/verify-live.mjs <url...>`，只读 PASS/FAIL 简表，不让主线程自己 curl/grep。
2. **阶段收尾及时换乘**：阶段收尾时建议主线程开新会话，靠项目 `.rankup/` 接续。
3. **排查与重活按收益委派**：独立且能完整描述的重活适合委派，以降低主线程上下文成本；串行定位可由主执行者完成。模型路由见本章「模型档位」，派单与收回按「主 Agent 与子 Agent 分工」，主 Agent 核对依据后再采用简报。
4. **后台任务善用自动通知**：后台任务完成会自动通知，不要轮询进度；子 agent 用 Monitor 等待时写明退出条件和超时。
5. **循环与精确取数防 rtk 篡改**：rtk 会把 `for … done` / `while read` 循环改坏（报 parse error near done），循环或精确取数命令前加 `RTK_DISABLED=1`。

## 二十一、禁止建设中内容与功能区域

**规则：rankup 任何环节产出的站点、页面、设计稿、样张与功能，都不得出现「建设中」类文案或未实现的功能区域。** 半成品观感会伤害用户信任与质量判断；把未完成能力摆出来也会让用户误以为已经可用。

- **文案范围**：正文、按钮、卡片、空状态、title、description、OG、alt、aria-label、JSON-LD、错误页、sitemap/feed 文字、llms.txt 等任何用户可见处均适用。禁止 coming soon、under construction、work in progress、WIP、TBD、TODO、stay tuned、check back、launching soon、not yet available、will be added/available、in development、待定、建设中、敬请期待、即将上线及同义表达；机械词表的唯一数组在 [`no-wip-check.mjs`](../scripts/no-wip-check.mjs)，同义表达仍须人工核对。
- **功能范围**：未实现的功能不展示入口、不留区块；禁止点了无响应或只弹待上线提示的按钮、没有后端的提交表单、无数据的期待卡片、占位 Pricing/Newsletter/Login 入口及空壳标签页。缺数据就省略该行或整个区块，不写占位话术。
- **设计范围**：设计稿、样张与设计说明同样适用；不能设计待上线状态的卡片或入口，也不能规定这类文案。页面与功能范围只纳入本版本能完整实现的能力。
- **判据**：渲染内容与附属公开文件词表命中为零；逐入口实际操作有实现与结果，需要后端的入口有真实闭环；设计稿与说明无待上线状态。机器检查不能证明功能闭环或覆盖所有同义表达，须配合逐入口与设计回读；阶段闸门只见 [`checklists.md`](checklists.md) 段 3、4、7。
- **例外**：表单控件的 `placeholder` 属性是输入提示，不算此类文案；代码里的 TODO 注释不属于用户可见文案，但不得渗入页面。代码标识符与 CSS 类名不是用户文案，不按裸源码词表命中判失败。

## 二十二、部署红线：先合入对应环境分支并推送，再部署

- **规则**：要部署哪个环境，就先把改动合并到该环境对应的分支（测试线进测试分支，生产进生产/默认分支）并推送到远端，再由团队现有流水线从该分支构建部署。没合并、没推送就不构建、不部署；禁止用本机未推送提交、功能分支或“叠加到在跑镜像”的方式出镜像。
- **为什么**：别人从分支拉代码发布。改动只在线上不在分支，下一次他人发布就会把它冲掉；反过来，不基于远端最新代码构建，会覆盖他人已上线的改动。【实测】某项目 2026-10-23 用本机未推送代码发布，覆盖了同事已上线修复。
- **发布前必核**：`git fetch` 后候选包含该环境远端分支最新头；线上在跑提交是候选的祖先；生产提交在测试分支有等价提交（`git cherry` / patch-id）；本机环境分支与远端同步、无未推送提交。
- **生产线改动再加三道关（预发、构建检查、发布后自测）**：
  1. **测试线通过不等于生产线通过**。两条环境线分支长期分叉（相差几十到几百个提交）时，把测试线的改动搬到生产线（回移植、cherry-pick、按 hunk 改写）必须在**目标线**上真实启动并验证，不能引用来源线的绿灯；代码要在目标线的依赖、配置与加载顺序下跑起来才算数。
  2. **先发预发再发生产**。预发与生产同分支同配置、通常共用数据，所以只验启动、读回镜像与启动日志、只读与冒烟流程，不写脏共享数据、不跑未授权的结构变更；没有独立预发的项目，在发布报告写明替代办法（用生产线分支加生产配置在隔离环境启动一次）。
  3. **构建期装配检查，红灯不出镜像**。使用装饰器或容器式依赖注入的服务（Nest、Midway、Inversify、Angular 一类），构建命令里挂两道机器检查：容器真实加载全部定义（每个 provider 都能解析）；模块循环依赖检查（带基线，新增一个环就红灯）。
  4. **发布后自测**。发布一完成就自动冒烟（登录、当前用户接口、核心读写、错误率），失败走流水线回退到发布前版本，结果写进发布报告。
- **经验：循环引用加装饰器注入**【实测】：TypeScript 装饰器类型元数据依赖模块加载顺序。两个模块互相 import 时，后加载的一方在注入点拿到的类型元数据可能为空，框架退回按属性名查找，查不到就抛“定义未找到”，服务能启动但每个请求都 500。同一份代码在加载顺序不同的两条分支上可能一边正常一边挂，所以测试线侥幸通过最危险。修法是打断环：把依赖放进函数内按需 `await import()` 并 try/catch，或抽出公共层或事件，不在顶层互相 import；再用第 3 条的检查拦住，不靠肉眼审。
- **判据**：发布报告有「分支合规」一节，逐条给上述证据与 PR / 合并链接、流水线记录；生产线改动另有「预发验证」「发布后自测」两节，各自给命令、读回结果与时间；缺任一项按未完成处理，先补合并推送再继续放量。项目可在自身 `CLAUDE.md` 写更细的分支映射、预发入口与检查命令。
