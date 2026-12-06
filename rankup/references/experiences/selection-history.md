# 选品复盘：旧七闸、防复发规则与历史读数

> 本文件是经验层：总结六轮选品复盘的核心教训与证据强度分层，只解释踩过的坑，不承担现行裁决。现行验证与立项裁决只见 [`playbooks/entry.md`](../playbooks/entry.md#选词判据只看两个)；候选经营观察字段见 [`selection-gates.md`](selection-gates.md)；采集工具见 [`playbooks/selection/generator.md`](../playbooks/selection/generator.md#9--候选生成器闸门体系之外)。

## 四条核心教训（防复发）

1. **先查约束与低成本信号，再花付费配额**：过去先拉昂贵词表、最后才看用户约束与付费逻辑，白烧几百次配额在「不适合独立开发者」或「几年用一次撑不起订阅」的方向上。
2. **CPC 不是付费意愿**：CPC 反映的是广告主买量意愿，不是用户订阅意愿；付费意愿要看真实交易痕迹，不拿 CPC 顶替。
3. **先验证，再下结论**：未跑完证据链不提前打高分或定档；缺项记「未知」，按 [`entry.md`](../playbooks/entry.md#4--判读) 判读。
4. **说法不确定的新兴方向，否决前必须反查站找词**：别凭自己猜的 1–2 个种子词判死，先用 `sitemap-diff.mjs` 等零配额方式看赛道里已有站点的真实措辞（编排见 [`P2`](../playbooks/research/p2-keyword-root.md#否决前必须反查只看种子词判不做是禁止的)）。

## 10 · 校准值速查表

当前 Google Trends 测量（默认 `gpts` 参考与折量口径）只见 [`trends.md`](../trends.md#gpts-基线判读到底怎么才算有搜索量唯一判据源)。以下两条历史单案例仅供提醒，不作普适系数：

- **Semrush 泛词易高估**：实测某泛词面板报 27,100/月，Trends 锚点折算上限约 8,960/月（约 3 倍偏差），每次须当轮核对。
- **日语「AI」词序差异极大**：实测 `AI 履歴書` 320/月 vs `履歴書 作成 AI` 未收录，查小语种词须测不同词序。

## 11 · 证据强度分层

按已观察到的真实行为记录强度，不把口头意愿当付费证据：

| 层级 | 例子 | 能说明什么 |
|---|---|---|
| 点赞 / 收藏 / 说有兴趣 | 帖获赞、「这想法不错」 | 引起注意，不证明试用或付款 |
| 愿意提供真实材料 | 发来自己的数据/文档 | 愿意沟通，不证明付款 |
| 实际试用并反馈 | 用了 MVP 并提意见 | 进入真实任务，不证明付款 |
| 愿意为约定结果付款 | 下单 / 订阅 / 付费试用 | 出现真实交易证据 |
| 复购 / 续费 / 主动推荐 | 续订、转介绍 | 长期价值信号（主动推荐不等于本人付费） |

**竞品定价页只证明行业有这种收费方式，不证明有人买单**；销量仍须找可核验的交易痕迹（见 [`demand-discovery.md`](demand-discovery.md)）。

## 13 · 流水线移交速查

| 阶段 | 入口 | 产出 |
|---|---|---|
| 候选生成 | [`generator.md`](../playbooks/selection/generator.md) / [`demand-sources.md`](../demand-sources.md) | 候选、来源与日期 |
| 背景观察 | [`selection-gates.md`](selection-gates.md) | 用户任务、范围与经营备注（未知如实写） |
| 主词验证 | [`entry.md`](../playbooks/entry.md#3--流水线) | 入口卡与三张清单指针 |
| 深查补漏 | [`P2`](../playbooks/research/p2-keyword-root.md) | 逐问法证据矩阵 |
| 裁决移交 | [`entry.md`](../playbooks/entry.md#4--判读) / [`stage-2`](../lifecycle/stage-2-positioning.md) | 两路结论与页面清单 |

注：旧 `gate-runner.mjs` 七闸模板已退出，本轮裁决直接按 `entry.md` 落盘。
