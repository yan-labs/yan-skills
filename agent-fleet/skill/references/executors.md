# 执行者与选人

**完整分工与选人顺位的唯一真源在 `~/.agent-fleet/README.md`**（本页不重复抄写长篇分工，只提供 CLI 派法与通道速查）。实时可用性以调遣令为准（`fleet-go order show`），路由以 `models.config.json` 为准，不可用项自动顺延；凭据与 keychain 探测规则见[凭据探测与安全边界](operations.md#凭据探测与安全边界)。**派单工具不设拦截，问题在执行中就地修**：调遣令 `停用`/`省着用` 只用于自动选人跳过与打一行提示，显式点名谁就派谁，桌面版的独立停用令除外。Apily（`apily`）与 `gemini`/`gemini-sub` 通道独立；直连 Google 路由不进顺位也不做兜底。

## 自动选人速查

省略 `--to`（覆盖普通不点名任务、`--stage brief`、`--for` 复核、`--scene snapshot-patrol`）以及裸 `fleet code` 均按同一顺位自动选人：**`agy` 优先 → `agy` 额度用尽（自动暂停约 5 小时）落到 Apily Neon（`--model apily-neon --xhigh`），不再自动选 Codex/GPT**。

| 入口 | 自动顺位 | 备注 |
|---|---|---|
| 普通任务（省略 `--to`） / `fleet code` | `agy` → `apily-neon --xhigh` | 显式 `--to gpt` 或 `--terra/--sol/--astra` 仍按点名走 Codex |
| 独立复核（`--for <原单名>`） | `agy` → `apily-neon --xhigh` | 一律全新独立会话，不用 GPT / Fable / Astra / Opus，最多一轮 |
| 写 brief / 拆解（`--stage brief`） | `agy` → `apily-neon --xhigh` | 也可由主会话或 Claude 子代理写；不派 GPT |
| 15 分钟巡检（`--scene snapshot-patrol`） | `agy` → `apily-neon --xhigh` → `sonnet` | 不派 GPT |

## 通道与参数速查

| 执行者 | 通道与派法 | 并发与额度 | 注意事项 |
|---|---|---|---|
| Gemini（`agy`） | 省略 `--to` 或 `--to gemini`（订阅 CLI，通道 `gemini-sub`） | 默认并发 20（`FLEET_AGY_MAX_PARALLEL`）；席位满排队并在 `fleet status` 显示 `queued` | 默认主力（编码、文案、复核、巡检、决策）；默认 `xhigh`；无总时长硬超时，20 分钟无输出空闲超时（`FLEET_AGY_IDLE_TIMEOUT_S`）；额度用尽自动暂停约 5 小时并落到 `apily-neon --xhigh` |
| Claude via `agy`（Sonnet / Opus） | `--to gemini --model agy-sonnet` / `--model agy-opus`（或省略 `--to`，也支持直填 `claude-sonnet-5-5-{low,medium,high}`、`claude-opus-5-5-{low,medium,high}`） | 共用 `agy` 20 并发与 `gemini-sub` 订阅额度 | **需要 Claude 模型时走 `agy` 的 Claude**（零 Claude API 费）；`agy-sonnet`/`agy-opus` 默认映射 `high`（`--low` 映射 `low`）；`fleet status` 记为 `agy:claude-*` |
| Gemini Neon（Apily） | `--to gemini --model apily-neon --xhigh`（独立通道 `apily`） | 按池容量并发；Apily 账户用量 | `agy` 没额度时的默认兜底（自动带 `--xhigh`）；独立通道不受 `gemini-sub` 停用影响 |
| Claude（MacBook 子代理 / API） | MacBook 子代理，或显式 `--to claude --tier <档>` | 订阅 / API | 需要 Claude 模型做后台任务优先走 `agy` 的 Claude；仅需应用内工具时走 MacBook 子代理；贵模型不做独立复核 |
| Grok / JEV | `--to grok` / `--to jev`（`fleet judge`） | 订阅 / API | 视频、图片与社媒调研用 Grok；结构化判断用 JEV |
| GPT（Codex / OpenAI API） | `--to gpt` / `--to openai` | 仅显式点名兼容 | 不再进任何自动选人顺位；显式 `--to gpt` 默认最新 Astra `high`（缓存不可用时用 `gpt-6.3-astra`），`--terra` 为 `xhigh`、`--sol` 为 `high` |

## Gemini 桌面版（仅 Mini）

桌面版与 agy 额度独立，agy 没额度时仍可显式派给桌面版。示例为 `fleet-go new read-doc --to gemini-app --model carbon --auth review --action 只读 --goal "概括仓库说明" --body brief.md`。Mini 只选已关联的 `~/PROJECT/kcsx/macmini`，不会退回个人主目录。任务说明中写明仓库路径。关联目录内的只读单默认直接读取原仓库。目录外的只读单会在关联目录内临时检出原仓库当前提交，不包含未提交的改动。可用 `--candidate-sha` 固定待审提交。任务结束后回收临时工作树，有改动时保留并报告。写代码默认在 `~/PROJECT/kcsx/macmini/.gemini-worktrees/<仓库名>/<单名>` 建独立工作树。合并推送后用 `fleet-go worktree prune <单名>` 回收，未合入的改动保留。Mini 需运行中文 Gemini.app、安装 GeminiDock 并具备本机辅助功能权限。每次发送前选择 Carbon 并核对模型控件，无法确认就停止，不支持思考档位。默认一次一单，含只读单。独立停启用 `fleet-go order set gemini-app 停用` 和 `fleet-go order set gemini-app 正常`，不参与自动选人或改道。

每单新建任务对话，不用复用池。巡检用 `fleet status`，运行中用 `fleet say <运行编号> "补充要求"`，本轮结束后在同一对话继续。报告由 fleet 从最后一轮回复回收。任务结束后核对创建编号和首条随机标记，删除后回读侧栏。手动追加的消息也会随本单删除。读取期间切到个人对话时，保留席位等待本单恢复，重新核实编号和首条标记后再读取。若有其他草稿或无法核实归属，保留对话并记录清理失败。终态后用 `fleet-go relaunch <单名> --new-session` 开新对话，另存报告，保留原报告。

## 选复审者

`fleet-go new <复审单名> --for <原单名>` 省 `--to` 时按 `src/routing.py` 自动选人并附原单路径、候选 SHA、风险档与复核原则（详见[独立复核](dispatch-discipline.md#独立复核)）：
- **一律新会话**：与 maker 不同会话即可，允许同模型新会话。
- **固定顺位**：`agy` 优先，没额度落到 Apily Neon（`--xhigh`）；**不用 GPT、Fable、Astra、Opus**，最多复核一轮。主力均不可用退到备用通道时在 brief 和报告标降级。
- **按风险分档**：遵守 `AGENTS.md §4.3`（`--risk high|normal` 可调，含发布或付费的原单不降档）。
