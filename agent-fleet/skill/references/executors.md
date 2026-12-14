# 执行者与选人

**完整分工与顺位唯一真源在 `~/.agent-fleet/README.md`「派单分工」**（编码、修复、文案、调研、skill 与规则主力交 Apily Neon；Codex 省着用，只派独立复核、复盘与方向判断，不派编程）。本页只提供 CLI 派法、自动选人现状与通道速查。实时可用性以调遣令为准（`fleet-go order show`），路由以 `models.config.json` 为准，凭据边界见[凭据探测与安全边界](operations.md#凭据探测与安全边界)。调遣令 `停用`/`省着用` 仅用于自动选人跳过与打一行提示，显式点名谁就派谁（桌面版独立停用令除外）。Apily（`apily`）与 `gemini`/`gemini-sub` 通道独立；直连 Google 路由不进顺位也不做兜底。

## 现行分工与自动选人速查

`fleet-go new` 省略 `--to`（含 `--stage brief`、`--for`、`--scene snapshot-patrol`）及裸 `fleet code` 的代码自动顺位按 `src/routing.py` 为 **`agy` → `apily-neon --xhigh`**（不自动选 Codex/GPT）；按现行分工派主力 Neon 或 Codex 复核时显式传入 `--to`：

| 入口 | 按分工推荐派法 | 省略 `--to` 自动顺位 |
|---|---|---|
| 编码 / 修复 / 文案 / 调研 / skill 与规则 | `--to gemini --model apily-neon --xhigh` | `agy` → `apily-neon --xhigh` |
| 独立复核（`--for <原单名>`） | 优先 Codex：`--to gpt --auth review --action 只读`；没额度用 Claude 子代理或 Neon（不用 Fable/Opus，最多一轮） | `agy` → `apily-neon --xhigh`（一律新会话） |
| 复盘 / 方向判断 | `--to gpt`（Codex 省着用，不派编程） | — |
| 写 brief / 拆解（`--stage brief`） | 省略 `--to`（也可由主会话或 Claude 子代理写，不派 GPT） | `agy` → `apily-neon --xhigh` |
| 15 分钟巡检（`--scene snapshot-patrol`） | 省略 `--to`（不派 GPT） | `agy` → `apily-neon --xhigh` → `sonnet` |

## 通道与参数速查

| 执行者 | 通道与派法 | 并发与额度 | 注意事项 |
|---|---|---|---|
| Gemini Neon（Apily） | `--to gemini --model apily-neon --xhigh`（独立通道 `apily`） | 按池容量并发；Apily 账户用量 | **编码、修复、文案、调研、skill 与规则主力**，也是 `agy` 没额度时的默认兜底；独立通道不受 `gemini-sub` 停用影响 |
| Gemini（`agy`） | 省略 `--to` 或 `--to gemini`（订阅 CLI，通道 `gemini-sub`） | 默认并发 20（`FLEET_AGY_MAX_PARALLEL`）；席位满排队并在 `fleet status` 显示 `queued` | 省略 `--to` 自动首选；默认 `xhigh`；无墙钟硬超时，20 分钟无输出空闲超时（`FLEET_AGY_IDLE_TIMEOUT_S`）；额度耗尽自动暂停约 5 小时并落到 `apily-neon --xhigh` |
| Claude via `agy`（Sonnet / Opus） | `--to gemini --model agy-sonnet` / `--model agy-opus`（或直填 `claude-{sonnet,opus}-5-5-{low,medium,high}`） | 共用 `agy` 20 并发与 `gemini-sub` 额度 | 需要 Claude 模型做后台任务优先走 `agy`（零 Claude API 费）；`agy-sonnet`/`agy-opus` 默认映射 `high`（`--low` 映射 `low`）；`fleet status` 记为 `agy:claude-*` |
| Claude（MacBook 子代理 / API） | MacBook 子代理，或显式 `--to claude --tier <档>` | 订阅 / API | UI 设计与实现及需应用内工具时用 MacBook 子代理（命令和代码经 `ssh mac-mini` 在 Mini 做）；Neon 做不了时接手；Fable/Opus 不做独立复核 |
| Codex（`gpt`） / OpenAI API | `--to gpt` / `--to openai` | Codex 省着用；OpenAI API 仅点名用 | **Codex 只派独立复核、复盘、方向判断，不派编程**；不进自动选人顺位；显式 `--to gpt` 默认最新 Astra `high`（缓存不可用时 `gpt-6.3-astra`），`--terra` 为 `xhigh`、`--sol` 为 `high` |
| Grok / JEV | `--to grok` / `--to jev`（`fleet judge`） | 订阅 / API | 图片、视频与社媒调研用 Grok；结构化判断用 JEV |

## Gemini 桌面版（仅 Mini）

桌面版与 `agy` 额度独立，`agy` 没额度时仍可显式派给桌面版。示例：`fleet-go new read-doc --to gemini-app --model carbon --auth review --action 只读 --goal "概括仓库说明" --body brief.md`。Mini 只选已关联的 `~/PROJECT/kcsx/macmini`，任务说明须写明仓库路径；关联目录内只读单直接读原仓库，目录外临时检出当前提交（可用 `--candidate-sha` 固定）并在结束后回收（有改动保留并报告）。写代码默认在 `~/PROJECT/kcsx/macmini/.gemini-worktrees/<仓库名>/<单名>` 建独立工作树，合并推送后用 `fleet-go worktree prune <单名>` 回收。Mini 需运行中文 Gemini.app、安装 GeminiDock 并具备辅助功能权限，不支持思考档位，默认一次一单；独立停启用 `fleet-go order set gemini-app 停用|正常`，不参与自动选人或改道。

每单新建任务对话，运行中用 `fleet say <运行编号> "补充要求"`，结束后核对创建编号与首条随机标记再删除并回读侧栏（无法核实归属时保留并记录清理失败）；终态后用 `fleet-go relaunch <单名> --new-session` 开新对话。

## 选复审者

`fleet-go new <复审单名> --for <原单名>` 自动附原单路径、候选 SHA、风险档与复核原则（详见[独立复核](dispatch-discipline.md#独立复核)）：
- **派法与顺位**：按上表分工另开新会话，优先显式 `--to gpt --auth review --action 只读`（写成「只读复核」合并闸门不认），没额度用 Claude 子代理或 Neon；省略 `--to` 走 `src/routing.py` 自动顺位 `agy → apily-neon --xhigh`（主力不可用落到备用通道时标降级）。
- **按风险分档**：遵守 `AGENTS.md §4.3`（`--risk high|normal` 可调，含发布或付费的原单不降档）。
