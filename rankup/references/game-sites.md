# 小游戏站：流量与变现执行链

用户提到「小游戏站」「游戏新词」「监控游戏站」「游戏 iframe」时按本文件执行；建站、上线、平台接入继续走 [`lifecycle/stage-5-launch.md`](lifecycle/stage-5-launch.md)。选词与立项裁决统一走 [`entry.md`](playbooks/entry.md)。

> **现行脚本边界（2026-09-28 起原 `game-opportunity` 模块已下线）**：
> 当前仅有 `game-newtitles.mjs`（平台发布源）、`game-platform-monitor.mjs`（多语种游戏平台 sitemap 新增页）、`sitemap-diff.mjs`（单站 sitemap 与 slug 词频）。旧的 `collect-checklist` / `plan` / `evaluate` / `render` / `decision-checklist` 均已删除；定时采集与决策任务必须如实标为「部分覆盖」，结果与观察池在 `.rankup/` 手工维护，绝不伪称全流程跑完。

## 一、目标与原则

小游戏站是流量生意：早发现上升游戏词 → 快接可玩供给 → 快速上线单游戏页 → 拿搜索/社媒流量 → 靠广告与扩页变现。广告流量型与付费工具分开记变现方式与成本背景，不另设选词门槛。

## 二、每天发现游戏新词

### 1. 上新平台与竞品 sitemap

```bash
node scripts/demand/game-newtitles.mjs --source steam --json --out .rankup/demand/games-steam.json
node scripts/demand/game-newtitles.mjs --source itch --json --out .rankup/demand/games-itch.json
node scripts/demand/game-newtitles.mjs --source poki --json --out .rankup/demand/games-poki.json

# 监控 .rankup/demand/game-platforms.json 中的多语种平台 sitemap（首次建 baseline，后续出新增页）
node scripts/demand/game-platform-monitor.mjs
node scripts/demand/game-platform-monitor.mjs --language de,pl,ja,ar,ru
node scripts/demand/sitemap-diff.mjs --domain example.com --all --slug-words --top-words 40
```

- 私有平台清单支持 `include` / `exclude` / `kind` / `timeout`，滤掉标签/分类杂页；候选页先 HTTP 验活，需登录或渲染走 OpenCLI。
- 同一游戏的多语言页合并为一个实体，分开记「平台首次收录时间」和「游戏实际发布时间」；更多源见 [`users-and-launches.md`](demand-sources/users-and-launches.md#七持续涌现新词的平台)。

### 2. 搜索与社区信号

- Trends 按 [`trends.md`](trends.md#gpts-基线判读到底怎么才算有搜索量唯一判据源)，Google SERP 按 [`seo-serp.md`](seo-serp.md#逐问法-google-读法)。
- 社区雷达（itch / GameJolt / Poki / CrazyGames / SteamDB / Reddit / YouTube / X）：按作者、文案、落地页合并同一次推广，避免把开发者跨平台自推算成多份独立需求。
- 新词在第 3 / 7 / 14 / 28 天复查；早期爆发参考线（仅作雷达观察，不判杀）：24h ≥3 位非官方发布者、≥2 类平台、发布速率 ≥ 前 7 天日均 3 倍，且互动 ≥20 或观看 ≥500。
- 下拉词出现 `play X online` / `X unblocked` / `X html5` 时补进问法池；反查补漏走 [`P2`](playbooks/research/p2-keyword-root.md)。

## 三、建立候选卡

核心字段：`name / aliases / slug`、`entity_type / keyword_clusters`、`first_seen / sources`、`market / language / player_need`、`trend`（GT 卡指针）、`question_chain`（按 [`seo-geo.md`](seo-geo.md#geo-反推测试ai-需求验证流程)）、`google_cards / entry_card`、`serp_shape`、`volume / KD / CPC`（带日期与口径）、`internal_traffic_risk`（区分平台内推与外部独立需求）、`top10_ref_domains`、`playable_source / embed`、`ship_time`、`difference`、`recheck_date`。

- 近 28 天总量与近 7 天方向分开写，「月度高、短期回落」不能写成「仍在上涨」；同义词不简单相加。
- 候选卡移交 [`entry.md`](playbooks/entry.md#选词判据只看两个) 做裁决，不直接宣布可上线。

## 四、接入游戏供给与快速上线

- **供给来源**：公开 iframe、发行平台、自研或开源游戏。先在桌面与移动端验渲染、操控、全屏、声音，再记入 `.rankup/integrations.md`（来源页、iframe URL、健康检查 URL、替代源），状态分 `active` / `watch` / `replace`。
- **最小单游戏页**：稳定 URL + 首屏直接展示游戏与开始按钮；加载态/全屏/音量/暂停/重开；玩法说明/技巧/FAQ/来源说明；完整 TDK/canonical/语言/OG/结构化数据；隐私/条款/联系/广告说明/404；移动端与正式域名冒烟通过。
- **扩张顺序**：单游戏首页 → 同游戏玩法/攻略/工具页 → 相邻游戏 → 已验证市场的多语言页。

## 五、流量、变现与持续监控

- **获客**：匹配搜索意图 → 游戏社区与创作者分发 → 成绩/挑战分享自传播 → 用 `backlink` Skill 做相关外链并验真实落地 → 放量高表现语种。
- **广告变现**：预留广告位但不挡游戏控制区；配根路径 `ads.txt`；接分析与 GSC；按国家/设备/页面盯覆盖率与 RPM（注意 CPC ≠ RPM，第三方 iframe 内收益不是站长收益）。
- **监控节奏**：每日跑 `game-newtitles.mjs`、`game-platform-monitor.mjs`、iframe 冒烟与核心流量/收入读数；第 3/7/14/28 天复查新词；每周看竞品词、外链与 `seo-audit.mjs`；每月盘点 iframe 稳定性与收入集中度。
- **迭代动作**：每轮结论写进 `.rankup/iterations.md`，按数据决定 **加码**（扩页/扩语种/扩外链）、**优化**（加载/留存/广告位）、**换源**（`watch/replace` 切替代 iframe）或 **转向**（切下一批上升词）。
