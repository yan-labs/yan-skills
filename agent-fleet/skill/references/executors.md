# 执行者与选人

本页是 Skill 内**执行者分工与选人顺位的唯一真源**（与 `~/.agent-fleet/README.md` 同步）。实时可用性以调遣令为准（`fleet-go order show`），路由以 `models.config.json` 为准，不可用项自动顺延。Neon 走 Kollab 网关（调遣令通道 `gemini`），`agy` 走订阅（通道 `gemini-sub`），两者独立；直连 Google 路由不进顺位也不做兜底。

## 选执行者

按任务性质从左往右取第一个可用项：

| 任务性质 | 现行顺位与约束 |
|---|---|
| 理解意图 | Neon（`--to gemini --model kollab-gateway-neon`） |
| 写 brief、拆解 | 派单主会话优先自己做（最懂上下文）；需外援再用 Neon（`--stage brief`），不派 GPT |
| 编码与修复 | Codex：默认 Terra（`xhigh`），复杂重要用 Sol（`high`）；fast 默认关 |
| 决策、方案 | Neon，或 Neon + Fable/Opus；**不让 GPT 做决策（Astra 不再用于决策）** |
| UI 设计与实现 | Neon 优先，次选 Sonnet |
| 画布上传 | 画布画完后，由 Haiku 子代理（Agent 工具）上传 |
| 文案、翻译、Skill 与规则改动 | Gemini `agy`（`--to gemini`）；`agy` 无额度时自动走 `kollab-gateway-neon` |
| 巡检（含 `snapshot-patrol`） | Gemini Neon → Gemini（`agy`）→ Claude Sonnet，**不派 GPT** |
| 独立复核（`--for`） | 一律新会话：Neon 优先，其次中档 GPT（Sol/Terra）；不用 Fable/Astra/Opus 等贵模型 |
| 视频、图片、社媒调研 | Grok（`--to grok`，媒体加 `--make image\|video`；图片也可用 Codex `imagegen`） |
| 结构化判断 / OpenAI API | JEV（`--to jev` / `fleet judge`）/ OpenAI API 仅用户点名时用（`--to openai`） |

外援写 brief 派前端单：`fleet-go new <名> --stage brief --goal "<用户原话>"`（省 `--to` 自动选 Neon；不可用由主会话自己写，不降级 GPT），执行单可带 `--brief-from <前端单名>`。

## 能力速查

| 执行者 | 通道与派法 | 成本 | 长处 | 注意事项 |
|---|---|---|---|---|
| Gemini Neon | `kollab-gateway-neon`（`--to gemini --model kollab-gateway-neon`） | Kollab 积分 | 意图、决策、UI、复核、巡检首选，`agy` 兜底；默认 `high`，深活可 `--xhigh` | 重大方案可加 Fable/Opus 交叉核对 |
| Gemini（agy） | `--to gemini`（订阅 CLI，并发 1） | 订阅 | 文案、翻译、Skill 与规则改动、巡检备选；默认 `xhigh` | 约 5 小时额度窗口，429 自动走 Neon |
| GPT Terra / Sol | `--to gpt`（Terra `xhigh`）/ `--sol`（`high`） | Codex 订阅 | 默认/复杂编码修复；复核次选 | 不做决策/巡检/UI 文案；Astra 仅保留兼容不进自动顺位 |
| Claude（Fable/Opus/Sonnet/Haiku） | MacBook 子代理或 Mini `--to claude --tier <档>` | 订阅 / API | Fable/Opus 协佐重大决策；Sonnet 做 UI/巡检备选；Haiku 传画布/杂活 | 贵模型不做独立复核；Mini API 停用自动跳过 |
| Grok / JEV / OpenAI API | `--to grok` / `--to jev` / `--to openai` | 订阅 / API | 媒体与社媒调研 / 结构化判断 / 点名才用 | Grok 402 等重置；OpenAI API 无订阅续跑 |

## 选复审者

`fleet-go new <复审单名> --for <原单名>` 省 `--to` 时按 `src/routing.py` 自动选人并附原单路径、候选 SHA、风险档与复核原则（详见[独立复核](dispatch-discipline.md#独立复核)）：
- **一律新会话**：与 maker 不同会话即可，允许同模型新会话。
- **固定顺位**：`Neon → 中档 GPT（Sol/Terra，maker 为 Sol 时 Terra 在前）→ Gemini（agy）`；**不用 Fable/Astra/Opus**。仅退到 `agy` 时在 brief 和报告标降级。
- **按风险分档**：遵守 `AGENTS.md §4.3`（`--risk high|normal` 可调，含发布或付费的原单不降档）。
