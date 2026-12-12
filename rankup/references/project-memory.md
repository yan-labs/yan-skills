# Rankup 项目记忆协议

项目记录按 `~/.agents/AGENTS.md`「置顶：自明性」写。每条先点明项目、结论和影响，再附证据。任务名、变更请求（PR）编号和提交哈希前写清改动。

## 核心原则：这是一部 Wiki，不是一本日志

- **`journal/` 是唯一日志**：按日期记录当天发生的事与判断原文；逐步操作和命令输出按 [`maintenance.md`](maintenance.md) 压缩成结论加依据。
- **其余文件全部是 Wiki**：回答「现在什么是真的、为什么」，**结论被推翻后必须原地改写**（不要只在晚一点的文件里补一句反驳），并指向新决策编号或日志日期。
- **时效契约**：所有会变化的事实（排名、索引数、流量、线上 URL、集成状态）必须带观察日期与验证方式。数字写清指标、基线、变化和实际影响；状态倒退时如实覆盖，不默认沿用过期数字。
- **提升路径（`journal/` → `topics/` → `decisions.md`）**：单次排障留在 `journal/`；可指导后续任务的重复结论提升到 `topics/`（保留日志来源链）；涉及选型/取舍的提升为 `decisions.md`（必须带可判定的复查/证伪条件）。

## 每次任务的读取顺序

1. 读 `.rankup/INDEX.md`（项目地图与「接力」）、`skill-state.json`、`PROJECT.md`。
2. 按当前任务只读相关专题文件，不全目录乱读。
3. **本轮要碰的词/方向/功能/渠道/域名，先 `grep -i` 一遍 `rejected.md`**：命中只能跳过并引用，或按复活条件写明复活依据后继续，禁止「没看到重做一遍」。
4. 涉及代码、部署、域名、索引或支付，动手前必须与真实代码/Git/线上系统核对；访问不到标「未实时验证」。

## 接力协议：任务随时可能中断，新会话必须立即接上

交接随进度写进 `INDEX.md` 顶部四字段和「## 接力」。没有 `.rankup/` 就写项目根目录的 `HANDOFF.md`。按自明性检查，新接手的人不翻对话也能判断做到哪、卡在哪、接下来谁做什么。

**什么时候写（硬性）**
1. 有状态变化（改文件、派任务、定结论）前先写一次；纯只读问答免写。
2. 每完成一个里程碑或派出/收回后台任务立刻覆盖更新（记下任务名和结果文件路径）。
3. 结束（完成/失败/叫停/等裁定）时按 [`maintenance.md`](maintenance.md) 走轻量或五步收尾，最后覆盖「接力」并同步 `plan.md` 与根层 `portfolio.md` / `projects.json`。
4. 写完 `grep -n "下一条要执行的动作" .rankup/INDEX.md` 确认落盘；「接力」只留当前状态，历史进 `journal/`。

**新会话怎么接（「继续」）**：定位项目（工作区根优先看 `portfolio.md` / `projects.json` 的 `last_activity`）→ 读 `INDEX.md` 顶部与「接力」→ 核对任务线目标（方向锚）与任务清单（worklist） → 查后台任务结果与 `git status` → 按 [`playbooks/resume.md`](playbooks/resume.md) 做三方对账（doctor 免对账）→ 确认未过期后直接执行「下一条要执行的动作」，不问要不要继续。压缩/换会话前核对目标、限制、产物、在途任务与下一动作（只存事实与指针）。

## `INDEX.md`：任何人一分钟内看懂项目现在在哪

顶部必须固定四个字段（缺一不可）：当前阶段（段 1–7）、上一个完成的关卡（含日期）、下一步动作（具体到可直接执行）、当前阻塞（无则写「无阻塞」）。

## 目录规范：常驻文件、保留什么、去哪里、多大

`rankup doctor` 与收尾清理按此表判定（上限为起步参考线，超了就整理，见 [`maintenance.md`](maintenance.md)）：

| 文件或目录 | 职责与只保留内容 | 不放（去哪） | 上限 |
|---|---|---|---|
| `INDEX.md` | 四导航字段、「接力」、项目概要（含测试身份）、读取顺序、文件状态、最近变化（5 条） | 历史接力、已完成明细、事实细节；活跃坑 ≤3 行 | 60 行 / 6 KB；接力 20 行 / 2 KB |
| `PROJECT.md` | 定位、目标、非目标、约束、成功指标 | 进度（`plan.md`）、取舍（`decisions.md`） | 60 行 / 12 KB |
| `plan.md` | 本轮工作项、验收、阻塞（原地更新） | 已稳定结论（`decisions.md`/`topics/`）、旧完成项 | 100 行 / 10 KB |
| `roadmap.md` | 长期阶段目标、进入/判定/放弃条件 | 单轮细节（`iterations.md`） | 150 行 / 16 KB |
| `decisions.md` | 仍有效的决策（含复查条件）；`superseded`/已完结压成一行 | 未拍板讨论、旧全文（当天 `journal/`） | 150 行 / 16 KB |
| `rejected.md` | 有效否决（理由、复活条件、证据）+ 末尾「已复活」指针 | 已复活原行（移出表，新条目进 `decisions.md`） | 200 行 / 20 KB |
| `keywords.md` | 当前目标词、页面映射、SERP 实况与复查日期 | 选词推演（`research/`） | 300 行 / 32 KB |
| `checks.md` | 各段闸门状态 ✅/⬜/⏸/❌ + 证据与日期 | 判据本身（在 Skill `checklists.md`） | 300 行 / 32 KB |
| `baseline.md`、`integrations.md`、`infrastructure.md`、`architecture.md`、`audit.md` | 当前状态（带观察日期）；`integrations.md` 是所有平台接入唯一看板（清单见 [`discipline.md`](discipline.md) 十） | 排障流水（`journal/`）、密钥真实值（禁写） | 各 300 行 / 24 KB |
| `iterations.md`、`experiments.md`、`releases.md` | 每轮/每实验/每发布一段（失败轮次必写被证伪假设） | 逐步操作 | 各 300 行 / 24 KB |
| `experience.md`、`topics/` | 仅本项目可复用的规则与专题知识（按[维护「七」](maintenance.md#七三层归属与项目记忆维护规范)） | 一次性细节、跨项目经验 | `experience.md` 300 行；`topics/` 单篇 150 行 |
| `research/` | 调研报告（`<词根>-<日期>.md` / `feature-<名>-<日期>.md`），开头须写「已否决对照」，原文不改；原始数据不常驻，结论进文档 | 未定论想法（`journal/`）、原始数据 | 单篇超 600 行拆附录 |
| `competitors.md` | 可选，仅非英语市场记录本地竞品（见 [`P2`](playbooks/research/p2-keyword-root.md#小语种候选词三关与本地竞品取词)） | — | — |
| `journal/` | `YYYY-MM-DD.md`，按日期记录观察与判断 | 命令输出、一次性 brief（压成结论） | 单篇 200 行 / 16 KB |
| `scripts/` | 项目专属脚本（`<动词-对象>.mjs`），登记在 `INDEX.md` | 数据产出 | — |
| `reports/` | 跨会话复用的分析报告（派单临时目录如 `~/.agent-reports/` 的报告收尾须迁入此处并改相对路径）；原始数据不常驻，结论进文档 | 过程文件（brief/截图/日志/未引用 raw data） | 超 10 篇压缩最早的 |
| `evidence/`、`agentic/`、脚本产物（`demand/`、`selection/`、`provider-audit/` 等） | 原始数据不常驻，结论进文档（仅保留 `.keep-data` 或常驻文件引用的小文件、断点状态） | 过程原始数据（收尾跑 `rankup-clean.mjs --apply` 清理） | — |
| `secrets.md`、`skill-state.json`、`review-state.json`、`tasks/` | 密钥元数据、版本状态、会话水位线、定时参数（`tasks/briefs/` 收口后压缩） | 密钥真实值 | — |

- **命名**：小写加连字符，日期 `YYYY-MM-DD` 放末尾；同名冲突合并到规范文件。
- **工作区根（组合项目层）**：`.rankup/` 可含 `README.md`、`portfolio.md`、`projects.json`、`log.md`，只做统筹指针与状态摘要，明细留在各项目 `.rankup/`，不一致以项目层为准并回写。`archive/`、`backlink/` 不按常驻体积检查。

## 初始化模板（按需创建，未知写 `待确认`）

### `INDEX.md`

```markdown
# Rankup 项目索引

- 项目：<名称> | 最近更新：<ISO 8601>
- 当前阶段：<阶段名和段号 1–7> | 上一个完成的关卡：<关卡 + 日期>
- 下一步动作：<可直接执行的一句话> | 当前阻塞：<原因和解除条件或「无阻塞」>

## 接力（新会话说「继续」时第一个读这里）

- 写入时间：<ISO 8601>
- 正在做的任务：<目标 + 验收条件>
- 本次限制与用户新纠正指针：<限制摘要 + 位置>
- 本轮已完成：<每条写结果与影响，附产物、提交哈希或链接，收尾压成一行>
- 下一条要执行的动作：<谁对什么执行哪条命令或操作，怎样算成功>
- 仍在运行的后台任务：<任务目的、任务名和结果路径，或「无」>
- 未提交的改动：<仓库 + 文件，或「无」>
- 已知坑与临时判断：<≤3 行活跃坑> | 明细指针：<plan.md>

## 项目概要

- 测试身份：位置/取 token 命令（身份标识、受控存储位置、依赖位置；同步派单包，不含秘密）

## 推荐读取顺序 / 文件状态 / 最近变化
```

### 其他核心文件最小结构

- **`PROJECT.md`**：产品（名/定位/用户/问题/价值/商业模式）、目标、非目标、约束、成功指标表（指标/基线/目标/时间窗/数据源）。
- **`decisions.md`**：`## DEC-YYYYMMDD-NN：<标题>` — 状态（`proposed/accepted/superseded`）、日期、背景、备选方案、决定、证据、影响、复查条件、关联。
- **`rejected.md`**：表列（对象 / 类型 / 否决日期 / 一句理由 / 复活条件 / 证据 / 状态）+ `## 已复活` 指针（复活时移出表并在 `decisions.md` 建新条目）。
- **`plan.md`**：目标、更新时间、表（优先级/工作项/负责人/状态/验收标准/依赖）、阻塞项。
- **`releases.md`**：`## <版本/SHA> — <时间>` — 环境、变更、部署目标、迁移、线上验证、监控、回滚点、证据、结论。
- **`journal/YYYY-MM-DD.md`**：`## <时间> — <任务>` — 结论、目标、观察、操作、验证、决定、经验、后续、关联。

## `secrets.md` 安全契约

固定八列：`name | purpose | environment | provider/storage location | owner | access status | rotated at | next rotation`。
**绝不写入**：任何真实密钥/token/OAuth 凭据/私钥/webhook secret/密码/OTP/支付卡信息/不必要 PII 或含上述信息的日志样本。真实值只放 Worker Secrets / Secrets Store / Stripe / CI Secrets；发现泄漏立即撤销轮换，仅在记忆中记事件与轮换状态。

## 写入与一致性规则

- 只写实测事实，推测标「假设」加复查条件。
- **改被引用的清单（如 `keywords.md`）前，先全仓 `grep` 谁在引用它**（特别是成功判定与放弃条件），同步改写防旧口径误判。
- 外部状态变化（域名/Worker/迁移/发布 SHA/索引）同步更新 `INDEX.md` 及全部关联文件；改旧数字直接覆盖新值，演变记入 `decisions.md` 与 `INDEX.md` 最近变化。

## 沉淀义务

只要项目有 `.rankup/`，**无论本轮是否调用 Rankup Skill、无论做什么类型任务**，完成后都须判断有无可复用沉淀（「下次遇到同类问题能否少走一遍」）；有就直接写并在回复里提一句，不请示。调研进 `research/`、否决进 `rejected.md`、目标词进 `keywords.md`、方向进 `roadmap.md`、单轮进 `iterations.md`、经验进 `experience.md` / `topics/`、排障进 `journal/`。

## 三层归属与全局层（资产位置）

经验归属判定见 [`maintenance.md`「七」](maintenance.md#七三层归属与项目记忆维护规范)：

| 层 | 位置 | 放什么 | 进 Git |
|---|---|---|---|
| Skill | 本仓库 | 剥离站点后仍成立的通用方法与规则 | 是（开源） |
| 项目 | `<project>/.rankup/` | 本站事实、数字、裁决、脚本、凭据位置 | 进项目仓 |
| 本机 | Skill 下 `registry.md` | 跨项目资产索引（`scripts/registry.mjs scan` 生成） | **否**（gitignore + 校验断言） |
| 用户全局 | `~/.rankup/`（`RANKUP_HOME` 可覆盖） | `preferences.md` / `lessons.md` / `upstream-candidates.md` / `config.json` | **否**（禁放 Skill 目录） |

## 可复用操作脚本

凡是「会再做一次」或「换站/换词要重跑」的操作，首次跑通即固化到 `.rankup/scripts/<动词-对象>.mjs`：参数化（缺参报人话错、不写死某站值）、登记在 `INDEX.md`、失效时修脚本不手工绕过、永不回流 Skill。
