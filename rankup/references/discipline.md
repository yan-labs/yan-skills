# 纪律、红线与执行规范

本文件管「怎么干活」：全权执行、脚本优先、浏览器与配额、测试身份、占位/组件库/建设中/部署红线。入口 `SKILL.md` 留摘要，被派单的执行者读 [`executor.md`](executor.md)。

## 一、执行纪律：全权委托

**在用户当前任务范围内全权执行，沿用已有授权；调用技能不扩大范围。用户明确的先审批、只规划、不提交等限制始终有效。**

- **全量执行，不问不等**：当前目标、必要依赖、本次引入的问题与阻碍验收的同根因问题一次做完；无关旧待办与新机会只记录。不重复索要已有授权，普通细节自主判断；必需信息无法获取/推断时才问。
- **分工与派单按 `/agent-fleet`**：主/子 Agent 分工、模型档位、复核与换手统一按 `/agent-fleet` 与全局规则，本 Skill 不另立一套。只回「已启动」不算交付。
- **范围扩张须用户圈定**：调研/筛选出的「技术上可行」候选清单，凡会产生不可逆公开后果的批量对外投递/发布，先摆清单由用户圈定本轮子集再执行。
- **收尾简报不留尾巴**：交付一段简报（做了什么 / 验证结果 / 真实阻塞及自动化到了哪一步），禁止以「还有 X 没做，要不要做？」结尾。
- **人机验证（结合 `AGENTS.md §〇`）**：遇到 CAPTCHA / 短信验证码等真正不可自动化的节点，先把前面全部步骤自动化完成（表单填好、页面用 `opencli` 在用户 Chrome 打开），无法自动化时明确报告卡点与当前页面位置。

### 测试身份与登录通路

- 开工先读项目索引「项目概要」、派单包（dispatch-kit）与项目记忆；**已有测试身份就直接用，不向用户重复索要**。新给的身份立即将标识与受控存储位置回写项目概要、派单包与记忆（秘密绝不写入）。
- **缺登录通道不等于缺输入**：在已有授权与访问控制内，穷尽取 token 脚本、云账号/SSM、admin 说明与历史报告并自行打通通路；仅本人短信验证码/开通权益这类真正需要用户本人权限的事项才记缺口，其余照常推进。
- 测试身份默认**只动该账号自己拥有的测试空间与测试页面**，用后清理回读；**不购买、不升级套餐、不绕过产品权益限制**，受限环节标未验或换该账号下合规资源继续。〔用户定〕

## 二、红线：先查脚本清单，禁止重造轮子

**清单里已有的能力一律调现成脚本，禁止现写等价实现或手工点界面；脚本坏了修脚本。**
查找顺序（命中即停）：1) 本 Skill 与兄弟 Skill（[`capability-map.md`](capability-map.md)）→ 2) `registry.md` → 3) `<project>/.rankup/scripts/` → 4) 都没有才新写并按 [`maintenance.md`「五」](maintenance.md#五维护-skill-源码rankup-本身) 固化。

- **取数优先级（公开 SERP 按 [`seo-serp.md`](seo-serp.md#serp-取数路线)）**：现有脚本 → HTTP/REST API → 用户浏览器 + 自动化脚本（OpenCLI）→ 手动 OpenCLI。禁止沙箱浏览器查需登录面板。
- **先亲眼看 SERP**：动工具前先看 Google/Bing 目标市场真实第一页；抓后台数据先查 [`provider-capabilities.md`](provider-capabilities.md) 跑现成脚本，没有再读 `backlink/references/harvest.md`。
- **`research-checklist.md` 是验收单，不是入口**；调研入口是 [`playbooks/research.md`](playbooks/research.md)。
- **Cloudflare 提示**：配好 `CLOUDFLARE_EMAIL` + `CLOUDFLARE_API_KEY` 或 `CLOUDFLARE_API_TOKEN` 免 `wrangler login`；Dashboard 开关点不动直接走 API。

## 三、配额前置检查与浏览器登录态

- **花配额前先查当前档位**：哥飞按 [`seo-webcafe.md`](seo-webcafe.md) 查实时目录与余额；Semrush/Similarweb 档位只在启动时打印一次（固定会话复用后不再刷），开工即定死规模。
- **不要抠 cookie**：HttpOnly 会话把 `fetch(..., {credentials:"include"})` 放进已登录页面用 OpenCLI `eval` 执行（eval 体一律包 IIFE，Bash 会话名用常量不用 `$$`）。哥飞工具优先走官方 `gefei` Skill。

## 五、浏览器与取数：规则在 `opencli` Skill，这里只留判据

**要登录态的浏览器动作用 OpenCLI 驱动用户本机 Chrome（dedicated 窗口）；自己项目的本地/预览页验收用 ego lite；禁止沙箱浏览器。** 例外与下载目录规则见 [`discipline/browser.md`](discipline/browser.md)；页面渲染等待判断链见 [`discipline/browser-rendering.md`](discipline/browser-rendering.md)。

## 六～十五、专项纪律指针

- **六、数据面板**：查能力先看 [`provider-capabilities.md`](provider-capabilities.md)，配额站不传 `--session`，详见 [`discipline/panels.md`](discipline/panels.md)。
- **七、兄弟 Skill**：查找顺序 `capability-map.md` → [`skill-ecosystem.md`](skill-ecosystem.md) → `find-skills`（已点名缺失则先装不跳过）。`ai-seo`/`seo-geo` 只读参考不跑付费脚本；`keyword-research` 严禁跑 Score 相。
- **八、高频操作坑**：见 [`experiences/ops-pitfalls.md`](experiences/ops-pitfalls.md)。
- **九、静默收尾焊进命令**：漏掉不会让构建/测试变红的步骤（IndexNow 推送、清缓存、打标签等）必须焊进出荷命令，见 [`search-platforms.md`](search-platforms.md#挂进发布流程这一节是规则不是建议)。
- **十、接入看板**：`.rankup/integrations.md` 逐项打 ✅ 附证据与日期，`rankup review` 线上实测核对，见 [`discipline/integrations-board.md`](discipline/integrations-board.md)。
- **十一、令牌位置**：Rankup 脚本用第三方令牌放 Skill 根目录 `.env`（环境变量优先），见 [`discipline/tokens.md`](discipline/tokens.md)。
- **十二、完成标准**：产出存在 + 构建/测试/迁移通过 + 线上实测通过（绿地建站须推远端私有仓）+ 本段 [`checklists.md`](checklists.md) 过闸记入 `.rankup/checks.md` + `.rankup/` 同步更新 + 简报说明证据与风险。
- **十三、`check` 与 `review` 边界**：分工见 [`commands.md`](commands.md#四个命令的分工)；`check` 零配额，命中升级条件直接声明转 `review`。
- **十四、占位红线**：全站零占位链接/文案/图片/联系/法律页，宁删勿留，见 [`discipline/placeholders.md`](discipline/placeholders.md)。
- **十五、面板漂移分诊**：先过五层分诊确认 `provider-drift` 才改 Skill，环境问题只记项目 `journal/`，见 [`discipline/drift-triage.md`](discipline/drift-triage.md)。

## 十六、组件库红线（段 3 / 段 4）：UI 只准来自组件库，不许自己造控件

任何页面控件一律取自 `components/ui/`（没有先 `pnpm dlx shadcn@latest add <组件>`，再没有装 Radix/React 带无障碍能力的成熟包），改样式走 `className`/variants。**禁止手写**下拉框、Dialog/Sheet、日期选择、分页、Toast、Tabs、Tooltip、Command 等基础控件；判据：`grep -rn 'role="dialog"\|role="listbox"\|role="combobox"\|<select' apps/` 命中处必须都能溯源到 `components/ui/` 或已安装包。

## 十七～二十、IndexNow、标识符抄录与省 Token

- **十七、IndexNow**：操作见 [`search-platforms.md`](search-platforms.md#12-indexnow)，验收见 [`checklists.md`](checklists.md) 段 5。
- **十八、严禁从截图或记忆抄录 ID/token/密钥**：Measurement ID、Project ID、CNAME/TXT 等必须从页面 DOM 文本或复制按钮直接取，拿到立刻写进代码/配置，上线后线上 HTML 反向 grep 核对。
- **二十、省 token**：验收优先 `node scripts/verify-live.mjs` 读简表；阶段收尾及时开新会话靠 `.rankup/` 接力；重活按 `/agent-fleet` 派单；后台任务靠自动通知不轮询，外部等待用 `fleet park`。

## 二十一、禁止建设中内容与功能区域

**任何产出（站点、页面、设计稿、样张、TDK/OG/JSON-LD/sitemap/llms.txt）严禁出现「建设中 / coming soon / WIP / TBD / TODO / 敬请期待 / 即将上线」等文案或未实现的功能区块/死按钮/占位入口。** 机械词表见 [`no-wip-check.mjs`](../scripts/no-wip-check.mjs)，同义表达人工核对；缺数据直接省略该行或区块（表单 `placeholder` 与源码 TODO 注释不渗入页面为例外）。

## 二十二、部署红线：先合入对应环境分支并推送，再部署

- **规则**：要部署哪个环境，先合并到该环境对应分支（测试进测试分支，生产进生产/默认分支）并推送远端，再由团队流水线构建部署；严禁用未推送提交、功能分支或叠加在跑镜像出包。
- **线上值守**：发布或线上写入开始即按 `/agent-fleet` 挂低成本值守每 10 分钟查实例就绪、错误日志、冒烟与关键指标，异常立即通知派单方并按回滚路径处理，稳定后结束并记入发布报告。
- **发布前必核**：`git fetch` 后候选含远端最新头；线上在跑提交是候选祖先；生产提交在测试分支有等价提交（`git cherry`/patch-id）；本机分支与远端同步。
- **生产线改动再加三步**：**测试线通过不等于生产线通过**，分叉线搬运须在目标线真实启动验证；先做**预发验证**（只验启动与只读冒烟，无独立预发在报告写替代方案）；再做**发布后自测**（登录、核心读写、错误率），失败按流水线回退。
- **判据**：发布报告须有「分支合规」节（含上述证据、合并链接、流水线记录；生产线另附预发验证与发布后自测命令/结果/时间），缺项不放量。
