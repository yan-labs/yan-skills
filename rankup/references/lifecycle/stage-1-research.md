# 生命周期 · 段 1：调研

> 开工先做[对账](../lifecycle.md#每段开头的固定动作对账)；闸门判据在 [`checklists.md`](../checklists.md) 段 1，本文件只写怎么做。

## 段 1：调研

原生 App 与网页先按 [`research.md` App 分支](../playbooks/research.md#app-市场验证分支)分流；网页证据不能代替商店与原生使用证据。

关键词调研的顺序、两路裁决与 KD 处理只见 [`entry.md`](../playbooks/entry.md#选词判据只看两个)；本段负责接收证据与移交，不另设筛子。

### 硬规则（全文，含「为什么」）

现行规则与方法只见 [`entry.md`](../playbooks/entry.md)，工具编排见 [`research.md`](../playbooks/research.md)。

### 输入

- 项目目标用户、场景、约束与商业目标。
- 搜索需求、趋势、竞品、社区反馈和可获得的真实交易信号。
- 已有站点的流量、转化、收入和客户反馈（如有）。

### 必做动作

1. 回读项目目标、约束与 `.rankup/research/` 旧证据，已否决候选查 `.rankup/rejected.md` 的理由与复测条件。
2. 明确用户任务、市场与语言；无主词先走 [`selection.md`](../playbooks/selection.md) 收集候选。
3. 按 [`entry.md`](../playbooks/entry.md#3--流水线)执行调研并登记入口卡。
4. GT 读数与默认 gpts 参考按 [`trends.md`](../trends.md#gpts-基线判读到底怎么才算有搜索量唯一判据源)记录。
5. 问法链路与三清单按 [`seo-geo.md`](../seo-geo.md#geo-反推测试ai-需求验证流程)取得并留原始证据。
6. 逐问法 Google 卡与意图核验按 [`seo-serp.md`](../seo-serp.md#逐问法-google-读法)记录。
7. 竞品反查、扩词补漏与新意图回流按 [P2](../playbooks/research/p2-keyword-root.md)执行。
8. 做 1.3 节的竞品变现分析，作为定位输入。
9. 按 1.4 的指针落两路结论，页面项移交段 2；未知与缺项保留在入口卡。

### 1.1 关键词证据的最低组成

证据包字段只见 [`entry.md`「产出」](../playbooks/entry.md#2--产出)。

### 1.2 意图核验：必须独立于搜索量做，不能用搜索量替代

逐问法的意图、页面类型与任务缺口核验只见 [`seo-serp.md「逐问法 Google 读法」`](../seo-serp.md#逐问法-google-读法)。

案例：一个高搜索量词被当成「MBTI 性格测试」词建页，建完才发现搜索者要找的是医院。量是真的，意图判错，页面白建；不能因量可观就跳过看 SERP 实际排的是什么。

### 1.3 竞品变现分析：作为定位输入，不是写商业计划

对每个进入候选池的赛道，记录同类站点用哪种变现方式（广告、订阅、单次付费、联盟、不变现），让段 2 知道自己在对标什么。一行结论 + 来源链接即可，不做财务预测、不逐个拆定价页。

多数时候一次 `curl` 就能定：对方页面挂的是 Stripe/Paddle/Creem 还是 AdSense/Ezoic。命令与信号清单见 [`seo-box.md`](../seo-box.md) 三；反查同一批人的站群用 `scripts/demand/site-network.mjs`。

### 1.4 裁决格式：每个词必须是决定，不是数据堆

结论字段、支持/反证/未知与复测条件只见 [`entry.md「产出与判读」`](../playbooks/entry.md#4--判读)。

### 步骤 check

完成验收只见 [`checklists.md` 段 1](../checklists.md#段-1--调研)；回读入口卡、原始证据与移交指针。

### 输出

- `.rankup/research/<词根>-<日期>.md`：入口卡、原始证据与三清单；字段只见 [`entry.md`](../playbooks/entry.md#2--产出)。
- `.rankup/keywords.md`：关键词与问法簇对应的结论、目标页及入口卡指针；待规划页面标状态。
- `.rankup/PROJECT.md`：目标用户、任务、约束与商业背景。
- `.rankup/decisions.md` / `.rankup/plan.md`：结论指针与下一步；不复制原始证据。
- 已有站点的 `.rankup/baseline.md`（如有）：流量、转化与收入的来源及日期。

### 完成门禁

按 [`checklists.md` 段 1](../checklists.md#段-1--调研)核完成态；关键词与立项判读只见 [`entry.md`](../playbooks/entry.md#4--判读)。

### 交给下一段的

| 移交产物 | 段 2 的用途 | 缺项处理 |
|---|---|---|
| 入口卡与两路结论指针 | 确定市场、语言与可做任务 | 原样带入未知及复测条件，不补造结论 |
| 三清单的页面项 → 问法簇 → 自然样本/追问核实与 Google 卡 | 按 [段 2 页面映射](stage-2-positioning.md#23-问法簇--页面--faqdescription与站点结构)规划首页、工具与内页 | 缺证据的页面保留规划状态，不当作已验证页面 |
| `.rankup/PROJECT.md` 的任务、约束与竞品变现背景 | 定产品形态、范围与非目标 | 补定位输入，不另作关键词裁决 |
