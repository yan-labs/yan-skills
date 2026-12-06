# 执行者与选人

本页是 Skill 内**执行者分工与选人顺位的唯一真源**（与 `~/.agent-fleet/README.md` 保持一致）。谁此刻可用以调遣令为准（`fleet-go order show`），路由以 `models.config.json` 为准；顺位里不可用的自动跳到下一个。Neon 走 Kollab 网关（调遣令通道 `gemini`），`agy` 走订阅（通道 `gemini-sub`），两者互不影响。Carbon 彻底不用；直连 Google 的路由不进顺位也不做兜底。

## 选执行者

按任务性质定位到一行，从左往右取第一个可用项：

| 任务性质 | 现行顺位与约束 |
|---|---|
| 理解意图 | Neon（`--to gemini --model kollab-gateway-neon`） |
| 写 brief、拆解 | 派单主会话优先自己做（最懂上下文）；需要外援再用 Neon（`fleet-go new <名> --stage brief`），不派 GPT |
| 编码与修复 | Codex：默认 Terra（effort `xhigh`），复杂重要用 Sol（effort `high`）；fast 默认关，Luna 停派 |
| 决策、方案 | Neon，或 Neon 加 Fable/Opus；**不让 GPT 做决策（Astra 不再用于决策）** |
| UI 设计与实现 | Neon 优先，次选 Sonnet |
| 画布上传 | 画布画完后，由 Haiku 子代理（Agent 工具）上传画布 |
| 文案、翻译、Skill 与规则改动 | Gemini `agy`（`--to gemini`）；`agy` 无额度时自动走 `kollab-gateway-neon` |
| 巡检（含 `snapshot-patrol`） | Gemini Neon → Gemini（`agy`）→ Claude Sonnet，**不派 GPT** |
| 独立复核（`--for`） | 一律新会话：Neon 优先，其次中档 GPT（Sol/Terra）；不用 Fable/Astra/Opus 等贵模型 |
| 视频、图片、社媒调研 | Grok（`--to grok`，媒体加 `--make image\|video`；图片也可用 Codex `imagegen`） |
| 结构化判断 | JEV（`--to jev` / `fleet judge`） |
| OpenAI API | 仅用户点名时用（`--to openai`） |

需要外援写 brief 时派前端单：`fleet-go new <名> --stage brief --goal "<用户原话>"`（省略 `--to` 自动选 Neon；不可用时由主会话自己写，不降级到 GPT），执行单可带 `--brief-from <前端单名>`。

## 能力表

| 执行者 | 通道与派法 | 成本来源 | 长处与适用场景 | 短板与常见故障 |
|---|---|---|---|---|
| Gemini Neon | Kollab 中转 `kollab-gateway-neon`（`--to gemini --model kollab-gateway-neon`） | Kollab 积分 | 理解意图、决策与方案、UI 首选、独立复核首选、巡检首选、`agy` 无额度自动兜底。思考档默认 high，深活可显式 `--xhigh` | 重大方案可加 Fable/Opus 交叉核对 |
| Gemini（agy） | `--to gemini`（`agy` 订阅 CLI，并发 1） | 订阅 | 文案、翻译、Skill 与规则改动、巡检备选；默认 `xhigh` | 个人额度约 5 小时窗口，429 时 `--to gemini` 自动走 `kollab-gateway-neon` |
| GPT Terra | `--to gpt`（默认档） | Codex 订阅 | 默认编码与修复执行（默认 `xhigh`）；独立复核次选 | 不做决策与巡检；不写 UI 文案与样式 |
| GPT Sol | `--to gpt --sol` | Codex 订阅 | 复杂、更重要的编码与后端修复（默认 `high`）；独立复核次选 | 不做决策与巡检；拒做先开新会话提思考档，再升 Terra→Sol |
| GPT Astra | `--to gpt --astra` | Codex 订阅 | 保留兼容档（默认 `medium`）；不再用于决策与复核 | 偏防御、易过度审查，不进自动顺位 |
| Fable / Opus / Sonnet / Haiku | MacBook 子代理 `executor-*` 或 Mini `--to claude --tier <档>` | 订阅 / API 月度额度 | Fable/Opus 仅用于协助 Neon 做重大决策方案；Sonnet 用于 UI 次选与巡检备选；Haiku 子代理用于画布上传与杂活 | 贵模型不用于独立复核；Mini API 额度停用时自动跳过 |
| Grok | `--to grok`，媒体加 `--make image\|video` | Grok Build 订阅 | 图片、视频、X 与社媒调研 | 余额用完报 402 |
| JEV | `--to jev`（`fleet judge`） | API | 结构化是非与选择判断 | 不生成自由文本 |
| OpenAI API | `--to openai` | API 月度额度 | 仅用户点名使用 | 无订阅会话续跑能力 |

## 选复审者

独立复核细节与全局原则见[派单纪律](dispatch-discipline.md#独立复核)。`fleet-go new <复审单名> --for <原单名>` 省略 `--to` 时，按源码 `src/routing.py` 自动选人并附原单路径、候选 SHA、风险档和复核原则：

- **一律新会话**：复核者与 maker 只需不同会话，同模型另开全新会话也允许。
- **固定顺位**：`Neon → 中档 GPT（Sol/Terra，若 maker 是 Sol 则 Terra 在前）→ Gemini（agy）`；**不使用 Fable、Astra、Opus**。
- **降级标记**：仅当 Neon 与中档 GPT 全部不可用、退到 `agy` 时在 brief 和报告里注明降级。
- **按风险分档**：遵守 `AGENTS.md §4.3`（高风险必查，低风险够用即停；`--risk high|normal` 可调，含发布或付费的原单不因 `--risk normal` 降档）。
