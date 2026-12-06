# 执行者与选人

**分工与选人顺位的唯一真源在 `~/.agent-fleet/README.md`**；本页提供对应 CLI 派法与通道速查。实时可用性以调遣令为准（`fleet-go order show`），路由以 `models.config.json` 为准，不可用项自动顺延。**派单工具不设拦截，问题在执行中就地修**：调遣令 `停用`/`省着用` 只用于自动选人跳过与打一行提示，显式点名谁就派谁。Neon 走 Kollab 网关（独立调遣令通道 `kollab-gateway`），`agy` 走订阅（通道 `gemini-sub`），两者互不影响；直连 Google 路由不进顺位也不做兜底。

## 选执行者（与 `~/.agent-fleet/README.md` 同步）

按任务性质从左往右取第一个可用项：

| 任务性质 | 现行顺位与约束 |
|---|---|
| 理解意图 | 当前对话，或 Neon（`--to gemini --model kollab-gateway-neon`） |
| 写 brief、拆解 | Neon、Carbon（`agy`），或 Claude 子代理（`--stage brief`，不派 GPT） |
| 编码与修复 | GPT（默认 Terra `xhigh`，复杂或重要的用 Sol `high`，fast 默认关）或 Neon |
| 决策、方案 | Neon、Carbon，或再加 Fable/Opus；**不用 GPT（Astra 不再用于决策）** |
| UI 设计与实现 | Neon，再 Sonnet；画布由 Haiku 子代理（Agent 工具）上传 |
| 文案、Skill 与规则 | `agy`（`--to gemini`）；没额度走 Kollab 网关 Neon（`kollab-gateway-neon`）；**文案和翻译不用 Carbon** |
| 15 分钟巡检（含 `snapshot-patrol`） | Neon（**不派 GPT**） |
| 执行者拒做 | 关旧会话开新会话，先提高思考档，再升级模型（Terra 换 Sol），还不行换 Neon |
| 独立复核（`--for`） | 一律新会话：Neon、Carbon 或中档 GPT（与编码同档：Terra `xhigh` / Sol `high`）；不用贵模型（Fable/Astra/Opus），最多一轮 |
| 验收收尾 | 主会话验收，出问题就地修，往前推进 |
| 视频、图片、社媒调研 | Grok（`--to grok`，媒体加 `--make image\|video`；图片也可用 Codex `imagegen`） |
| 结构化判断 / OpenAI API | JEV（`--to jev` / `fleet judge`）/ OpenAI API 仅用户点名时用（`--to openai`） |

外援写 brief 派前端单：`fleet-go new <名> --stage brief --goal "<用户原话>"`（省 `--to` 自动选 Neon；也可交 Carbon 或 Claude 子代理，不派 GPT），执行单可带 `--brief-from <前端单名>`。

## 能力速查

| 执行者 | 通道与派法 | 成本 | 长处 | 注意事项 |
|---|---|---|---|---|
| Gemini Neon | `kollab-gateway-neon`（独立通道 `kollab-gateway`，`--to gemini --model kollab-gateway-neon`） | Kollab 积分 | 意图、写 brief、编码、决策、UI、复核、15 分钟巡检、`agy` 兜底、GPT 拒做兜底；默认 `high`，深活可 `--xhigh` | 重大决策可加 Carbon / Fable / Opus |
| Gemini（agy / Carbon） | `--to gemini`（订阅 CLI，通道 `gemini-sub`，并发 1） | 订阅 | 文案、Skill 与规则改动；Carbon 可用于写 brief/拆解、决策、独立复核；默认 `xhigh` | 文案和翻译不用 Carbon；约 5 小时额度窗口，429 自动走 Neon |
| GPT Terra / Sol | `--to gpt`（Terra `xhigh`）/ `--sol`（`high`） | Codex 订阅 | 默认/复杂编码修复；独立复核中档候补（与编码同档） | 不做决策/巡检/UI 文案；Astra 仅保留兼容不进自动顺位 |
| Claude（Fable/Opus/Sonnet/Haiku） | MacBook 子代理或 Mini `--to claude --tier <档>` | 订阅 / API | 子代理写 brief/拆解；Fable/Opus 协佐决策；Sonnet 做 UI 次选；Haiku 传画布/杂活 | 贵模型不做独立复核；Mini API 停用自动跳过 |
| Grok / JEV / OpenAI API | `--to grok` / `--to jev` / `--to openai` | 订阅 / API | 媒体与社媒调研 / 结构化判断 / 点名才用 | Grok 402 等重置；OpenAI API 无订阅续跑 |

## 选复审者

`fleet-go new <复审单名> --for <原单名>` 省 `--to` 时按 `src/routing.py` 自动选人并附原单路径、候选 SHA、风险档与复核原则（详见[独立复核](dispatch-discipline.md#独立复核)）：
- **一律新会话**：与 maker 不同会话即可，允许同模型新会话。
- **固定顺位**：Neon、Carbon 或中档 GPT（与编码同档：Terra `xhigh` / Sol `high`，maker 为 Sol 时 Terra 在前）；**不用 Fable/Astra/Opus**，最多复核一轮。自动顺位退到 `agy` 备选时在 brief 和报告标降级。
- **按风险分档**：遵守 `AGENTS.md §4.3`（`--risk high|normal` 可调，含发布或付费的原单不降档）。
