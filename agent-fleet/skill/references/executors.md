# 执行者与选人

按 `~/.agent-fleet/README.md`「派单分工」选执行者。

用 `fleet-go order show` 查可用性。`停用`和`省着用`影响自动选人和提示。显式指定通道可以派发，Gemini 桌面版有独立停用令。网关参数见 `models.config.json`，凭据规则见[操作细则](operations.md#凭据探测与安全边界)。

## 省略执行者参数时

`fleet-go new` 省略 `--to` 时由 `src/routing.py` 按场景和可用性选人。`fleet code` 默认走 `agy`，额度用尽时走 `apily-neon --xhigh`。

## 通道与参数速查

| 执行者 | 通道与派法 | 并发与额度 | 注意事项 |
|---|---|---|---|
| Apily Neon | `--to gemini --model apily-neon --xhigh` | 按池容量并发 | `apily` 额度和调遣令独立于 `gemini-sub` |
| Gemini（`agy`） | `--to gemini` | 默认并发 20（`FLEET_AGY_MAX_PARALLEL`） | 默认 `xhigh`，空闲 20 分钟超时（`FLEET_AGY_IDLE_TIMEOUT_S`）。满席显示 `queued` |
| Claude via `agy` | `--to gemini --model agy-sonnet` 或 `--model agy-opus` | 共用 `gemini-sub` | 默认映射 `high`，`--low` 映射 `low`，状态显示 `agy:claude-*` |
| Claude | MacBook 子代理，或 `--to claude --tier <档>` 调 API | 订阅或 API | 子代理的命令和代码在 Mini 执行 |
| Codex / OpenAI API | `--to gpt` / `--to openai` | 订阅或 API | [Codex 档位](codex-coding.md) · [OpenAI API 入口](openai-bridge.md) |
| Grok / JEV | `--to grok` / `--to jev` | 订阅 / API | [Grok CLI](grok-cli.md) · [JEV 结构化输出](judge.md) |

## Gemini 桌面版（仅 Mini）

桌面版与 `agy` 额度独立。示例：`fleet-go new read-doc --to gemini-app --model carbon --auth review --action 只读 --goal "概括仓库说明" --body brief.md`。Mini 只选已关联的 `~/PROJECT/kcsx/macmini`，任务说明须写明仓库路径；关联目录内只读单直接读原仓库，目录外临时检出当前提交（可用 `--candidate-sha` 固定）并在结束后回收（有改动保留并报告）。写代码默认在 `~/PROJECT/kcsx/macmini/.gemini-worktrees/<仓库名>/<单名>` 建独立工作树，合并推送后用 `fleet-go worktree prune <单名>` 回收。Mini 需运行中文 Gemini.app、安装 GeminiDock 并具备辅助功能权限，不支持思考档位，默认一次一单；独立停启用 `fleet-go order set gemini-app 停用|正常`，不参与自动选人或改道。

每单新建任务对话，运行中用 `fleet say <运行编号> "补充要求"`，结束后核对创建编号与首条随机标记再删除并回读侧栏（无法核实归属时保留并记录清理失败）；终态后用 `fleet-go relaunch <单名> --new-session` 开新对话。

## 选复审者

`fleet-go new <复审单名> --for <原单名>` 自动附原单路径、候选 SHA、风险档与复核原则（详见[独立复核](dispatch-discipline.md#独立复核)）：
- **只读参数**：另开新会话，传 `--auth review --action 只读`。合并闸门依赖动作值 `只读`。
- **按风险分档**：遵守 `AGENTS.md §4.3`（`--risk high|normal` 可调，含发布或付费的原单不降档）。
